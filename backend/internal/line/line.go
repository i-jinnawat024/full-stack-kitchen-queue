// Package line talks to the LINE platform: webhook signatures, LIFF ID token
// verification, and the reply / push message APIs.
package line

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const defaultBaseURL = "https://api.line.me"

var ErrInvalidIDToken = errors.New("invalid LINE ID token")

type Message struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

func Text(s string) Message { return Message{Type: "text", Text: s} }

type Profile struct {
	UserID    string
	Name      string
	ExpiresAt time.Time
}

type IDTokenVerifier interface {
	VerifyIDToken(ctx context.Context, idToken string) (Profile, error)
}

type Replier interface {
	Reply(ctx context.Context, replyToken string, msgs ...Message) error
}

type Pusher interface {
	Push(ctx context.Context, to, retryKey string, msgs ...Message) error
}

// APIError is a non-2xx answer from LINE.
type APIError struct {
	Status int
	Body   string
}

func (e *APIError) Error() string { return fmt.Sprintf("LINE API %d: %s", e.Status, e.Body) }

// IsRetryable: rate limits, server errors and network failures are worth
// retrying; 4xx (bad token, blocked user, bad request) are not.
func IsRetryable(err error) bool {
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return apiErr.Status == http.StatusTooManyRequests || apiErr.Status >= 500
	}
	return err != nil && !errors.Is(err, context.Canceled)
}

// VerifySignature checks X-Line-Signature: base64(HMAC-SHA256(channelSecret, body)).
// It proves the webhook really came from LINE and was not modified.
func VerifySignature(channelSecret string, body []byte, signature string) bool {
	got, err := base64.StdEncoding.DecodeString(signature)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, []byte(channelSecret))
	mac.Write(body)
	return hmac.Equal(mac.Sum(nil), got) // constant time, no timing leak
}

// Client is the real LINE API client.
type Client struct {
	AccessToken    string // Messaging API channel access token
	LoginChannelID string // LINE Login channel that owns the LIFF app
	BaseURL        string
	HTTP           *http.Client
}

func NewClient(accessToken, loginChannelID string) *Client {
	return &Client{
		AccessToken:    accessToken,
		LoginChannelID: loginChannelID,
		BaseURL:        defaultBaseURL,
		HTTP:           &http.Client{Timeout: 10 * time.Second},
	}
}

func (c *Client) Reply(ctx context.Context, replyToken string, msgs ...Message) error {
	return c.postJSON(ctx, "/v2/bot/message/reply", "", map[string]any{"replyToken": replyToken, "messages": msgs})
}

// Push sends a message at any time. It uses the push quota, so the app only
// pushes for things the customer is waiting for (food ready, cancelled).
//
// retryKey makes the push idempotent on LINE's side: sending the same key
// again gets 409 instead of a second message, so a retry after a timeout
// cannot double-notify the customer.
func (c *Client) Push(ctx context.Context, to, retryKey string, msgs ...Message) error {
	err := c.postJSON(ctx, "/v2/bot/message/push", retryKey, map[string]any{"to": to, "messages": msgs})
	var apiErr *APIError
	if errors.As(err, &apiErr) && apiErr.Status == http.StatusConflict {
		return nil // LINE already accepted a request with this retry key
	}
	return err
}

func (c *Client) postJSON(ctx context.Context, path, retryKey string, body any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.AccessToken)
	if retryKey != "" {
		req.Header.Set("X-Line-Retry-Key", retryKey)
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return &APIError{Status: resp.StatusCode, Body: string(msg)}
	}
	return nil
}

// VerifyIDToken asks LINE whether a LIFF ID token is genuine and returns the
// user it belongs to. Never trust a userId the browser sends directly.
func (c *Client) VerifyIDToken(ctx context.Context, idToken string) (Profile, error) {
	form := url.Values{"id_token": {idToken}, "client_id": {c.LoginChannelID}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+"/oauth2/v2.1/verify",
		strings.NewReader(form.Encode()))
	if err != nil {
		return Profile{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return Profile{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusBadRequest {
		return Profile{}, ErrInvalidIDToken
	}
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return Profile{}, &APIError{Status: resp.StatusCode, Body: string(msg)}
	}
	var body struct {
		Sub  string `json:"sub"`
		Name string `json:"name"`
		Exp  int64  `json:"exp"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return Profile{}, err
	}
	if body.Sub == "" {
		return Profile{}, ErrInvalidIDToken
	}
	return Profile{UserID: body.Sub, Name: body.Name, ExpiresAt: time.Unix(body.Exp, 0)}, nil
}

// LogClient stands in for LINE during local development: it logs messages
// instead of sending them.
type LogClient struct{ Log *slog.Logger }

func (l LogClient) Reply(_ context.Context, replyToken string, msgs ...Message) error {
	l.Log.Info("LINE reply (dev, not sent)", "reply_token", replyToken, "messages", msgs)
	return nil
}

func (l LogClient) Push(_ context.Context, to, retryKey string, msgs ...Message) error {
	l.Log.Info("LINE push (dev, not sent)", "to", to, "retry_key", retryKey, "messages", msgs)
	return nil
}
