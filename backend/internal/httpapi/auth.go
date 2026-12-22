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

	// The kitchen tablet is shared, so owner rights on it end soon by themselves.
	ownerCookie = "owner_session"
	ownerTTL    = 15 * time.Minute
)

// Session kinds are part of the signature, so a shop session can never be
// passed off as an owner session.
const (
	kindShop  = "shop"
	kindOwner = "owner"
)

// shop requires a valid shop session cookie. The kitchen screen polls all day,
// so a session past half its life is renewed: the screen must never drop to
// the PIN page, silent, in the middle of a shift.
func (a *api) shop(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := r.Cookie(shopCookie)
		if err != nil || !validSession(a.SessionSecret, kindShop, c.Value, time.Now()) {
			writeError(w, http.StatusUnauthorized, "unauthorized", "กรุณาใส่ PIN ร้าน")
			return
		}
		if !validSession(a.SessionSecret, kindShop, c.Value, time.Now().Add(sessionTTL/2)) {
			a.setShopSession(w, r)
		}
		h(w, r)
	})
}

// owner requires the owner's PIN on top of the shop session. Changing the menu
// changes prices, which kitchen staff should not be able to do by accident.
func (a *api) owner(h http.HandlerFunc) http.Handler {
	return a.shop(func(w http.ResponseWriter, r *http.Request) {
		if !a.isOwner(r) {
			writeError(w, http.StatusForbidden, "owner_required", "กรุณาใส่ PIN เจ้าของร้าน")
			return
		}
		h(w, r)
	})
}

func (a *api) isOwner(r *http.Request) bool {
	c, err := r.Cookie(ownerCookie)
	return err == nil && validSession(a.SessionSecret, kindOwner, c.Value, time.Now())
}

func (a *api) shopLogin(w http.ResponseWriter, r *http.Request) {
	if a.checkPIN(w, r, a.loginFails, a.ShopPIN) {
		a.setShopSession(w, r)
		w.WriteHeader(http.StatusNoContent)
	}
}

func (a *api) ownerLogin(w http.ResponseWriter, r *http.Request) {
	if a.checkPIN(w, r, a.ownerFails, a.OwnerPIN) {
		setSessionCookie(w, r, ownerCookie, signSession(a.SessionSecret, kindOwner, time.Now().Add(ownerTTL)), int(ownerTTL.Seconds()))
		w.WriteHeader(http.StatusNoContent)
	}
}

func (a *api) ownerLogout(w http.ResponseWriter, r *http.Request) {
	setSessionCookie(w, r, ownerCookie, "", -1)
	w.WriteHeader(http.StatusNoContent)
}

// checkPIN reads {"pin": "..."} and answers the request itself when it is wrong.
func (a *api) checkPIN(w http.ResponseWriter, r *http.Request, fails *failLimiter, pin string) bool {
	// Take a guess from this address's budget first; hand it back on success,
	// so only wrong PINs count and the owner is never locked out by someone
	// else guessing from another address.
	refund, ok := fails.reserve(clientIP(r))
	if !ok {
		writeError(w, http.StatusTooManyRequests, "rate_limited", "ลองบ่อยเกินไป รอสักครู่")
		return false
	}
	var body struct {
		PIN string `json:"pin"`
	}
	if !decodeJSON(w, r, &body) {
		return false
	}
	// Compare hashes so the comparison takes the same time whatever the input
	// length, which leaks nothing about the PIN.
	got, want := sha256.Sum256([]byte(body.PIN)), sha256.Sum256([]byte(pin))
	if pin == "" || !hmac.Equal(got[:], want[:]) {
		writeError(w, http.StatusUnauthorized, "wrong_pin", "PIN ไม่ถูกต้อง")
		return false
	}
	refund()
	return true
}

func (a *api) setShopSession(w http.ResponseWriter, r *http.Request) {
	setSessionCookie(w, r, shopCookie, signSession(a.SessionSecret, kindShop, time.Now().Add(sessionTTL)), int(sessionTTL.Seconds()))
}

func setSessionCookie(w http.ResponseWriter, r *http.Request, name, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     "/api/shop",
		MaxAge:   maxAge,
		HttpOnly: true, // JavaScript cannot read it, so XSS cannot steal it
		Secure:   r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https",
		SameSite: http.SameSiteLaxMode,
	})
}

// A session is "<expiry unix>.<hmac>". The server keeps no session table:
// the signature proves the server issued it, and the expiry is inside it.
func signSession(secret []byte, kind string, exp time.Time) string {
	e := strconv.FormatInt(exp.Unix(), 10)
	return e + "." + sessionMAC(secret, kind, e)
}

func validSession(secret []byte, kind, v string, now time.Time) bool {
	e, mac, ok := strings.Cut(v, ".")
	if !ok {
		return false
	}
	if !hmac.Equal([]byte(mac), []byte(sessionMAC(secret, kind, e))) {
		return false
	}
	exp, err := strconv.ParseInt(e, 10, 64)
	return err == nil && now.Unix() < exp
}

func sessionMAC(secret []byte, kind, payload string) string {
	m := hmac.New(sha256.New, secret)
	m.Write([]byte(kind + ":" + payload))
	return hex.EncodeToString(m.Sum(nil))
}
