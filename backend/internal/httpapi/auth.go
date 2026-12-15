package httpapi

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
)

var errUnauthorized = errors.New("unauthorized")

// customer authenticates a LIFF user and passes their LINE user id on.
func (a *api) customer(h func(http.ResponseWriter, *http.Request, string)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		userID, err := a.customerID(r)
		if err != nil {
			writeError(w, http.StatusUnauthorized, "unauthorized", "กรุณาเปิดผ่าน LINE ใหม่อีกครั้ง")
			return
		}
		h(w, r, userID)
	})
}

func (a *api) customerID(r *http.Request) (string, error) {
	// Dev mode: pretend to be any customer with a header, no LINE needed.
	// config.Load refuses to start with DEV_AUTH outside development.
	if a.DevAuth {
		if u := r.Header.Get("X-Dev-User"); u != "" {
			return "dev:" + u, nil
		}
	}
	tok, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || tok == "" || a.Verifier == nil {
		return "", errUnauthorized
	}
	p, err := a.Verifier.VerifyIDToken(r.Context(), tok)
	if err != nil {
		return "", err
	}
	return p.UserID, nil
}

const (
	shopCookie = "shop_session"
	sessionTTL = 12 * time.Hour
)

// shop requires a valid shop session cookie.
func (a *api) shop(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := r.Cookie(shopCookie)
		if err != nil || !validSession(a.SessionSecret, c.Value, time.Now()) {
			writeError(w, http.StatusUnauthorized, "unauthorized", "กรุณาใส่ PIN ร้าน")
			return
		}
		h(w, r)
	})
}

func (a *api) shopLogin(w http.ResponseWriter, r *http.Request) {
	// Take a guess from this address's budget first; hand it back on success,
	// so only wrong PINs count and the owner is never locked out by someone
	// else guessing from another address.
	refund, ok := a.loginFails.reserve(clientIP(r))
	if !ok {
		writeError(w, http.StatusTooManyRequests, "rate_limited", "ลองบ่อยเกินไป รอสักครู่")
		return
	}
	var body struct {
		PIN string `json:"pin"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	// Compare hashes so the comparison takes the same time whatever the input
	// length, which leaks nothing about the PIN.
	got, want := sha256.Sum256([]byte(body.PIN)), sha256.Sum256([]byte(a.ShopPIN))
	if !hmac.Equal(got[:], want[:]) {
		writeError(w, http.StatusUnauthorized, "wrong_pin", "PIN ไม่ถูกต้อง")
		return
	}
	refund()
	http.SetCookie(w, &http.Cookie{
		Name:     shopCookie,
		Value:    signSession(a.SessionSecret, time.Now().Add(sessionTTL)),
		Path:     "/api/shop",
		MaxAge:   int(sessionTTL.Seconds()),
		HttpOnly: true, // JavaScript cannot read it, so XSS cannot steal it
		Secure:   r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https",
		SameSite: http.SameSiteLaxMode,
	})
	w.WriteHeader(http.StatusNoContent)
}

// A session is "<expiry unix>.<hmac>". The server keeps no session table:
// the signature proves the server issued it, and the expiry is inside it.
func signSession(secret []byte, exp time.Time) string {
	e := strconv.FormatInt(exp.Unix(), 10)
	return e + "." + sessionMAC(secret, e)
}

func validSession(secret []byte, v string, now time.Time) bool {
	e, mac, ok := strings.Cut(v, ".")
	if !ok {
		return false
	}
	if !hmac.Equal([]byte(mac), []byte(sessionMAC(secret, e))) {
		return false
	}
	exp, err := strconv.ParseInt(e, 10, 64)
	return err == nil && now.Unix() < exp
}

func sessionMAC(secret []byte, payload string) string {
	m := hmac.New(sha256.New, secret)
	m.Write([]byte("shop:" + payload))
	return hex.EncodeToString(m.Sum(nil))
}
