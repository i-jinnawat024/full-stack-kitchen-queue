package httpapi

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestSessionRoundTrip(t *testing.T) {
	secret := []byte("0123456789abcdef0123456789abcdef")
	now := time.Now()
	v := signSession(secret, kindShop, now.Add(time.Hour))

	if !validSession(secret, kindShop, v, now) {
		t.Fatal("fresh session rejected")
	}
	if validSession(secret, kindShop, v, now.Add(2*time.Hour)) {
		t.Fatal("expired session accepted")
	}
	if validSession([]byte("another-secret-another-secret-xx"), kindShop, v, now) {
		t.Fatal("session signed with another secret accepted")
	}
	// Pushing the expiry forward without re-signing must fail.
	forged := signSession(secret, kindShop, now.Add(time.Hour))
	forged = "9999999999" + forged[len("9999999999"):]
	if validSession(secret, kindShop, forged, now) {
		t.Fatal("forged expiry accepted")
	}
	for _, bad := range []string{"", ".", "abc", "123.zz"} {
		if validSession(secret, kindShop, bad, now) {
			t.Fatalf("garbage %q accepted", bad)
		}
	}
}

// The kitchen screen polls all day; its session must be extended before it
// runs out, but not re-issued on every request.
func TestShopSessionIsRenewedPastHalfItsLife(t *testing.T) {
	a := &api{Deps: Deps{SessionSecret: []byte("0123456789abcdef0123456789abcdef")}}
	h := a.shop(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })

	for _, tc := range []struct {
		name  string
		left  time.Duration
		code  int
		renew bool
	}{
		{"fresh", sessionTTL - time.Minute, http.StatusOK, false},
		{"past half", sessionTTL/2 - time.Minute, http.StatusOK, true},
		{"expired", -time.Minute, http.StatusUnauthorized, false},
	} {
		r := httptest.NewRequest("GET", "/api/shop/orders", nil)
		r.AddCookie(&http.Cookie{Name: shopCookie, Value: signSession(a.SessionSecret, kindShop, time.Now().Add(tc.left))})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.code || (len(w.Result().Cookies()) == 1) != tc.renew {
			t.Errorf("%s: code=%d cookies=%v", tc.name, w.Code, w.Result().Cookies())
		}
	}
}

// Kitchen staff hold a shop session. It must not open the owner's endpoints,
// not even when its value is copied into the owner cookie.
func TestOwnerEndpointsNeedTheOwnerSession(t *testing.T) {
	secret := []byte("0123456789abcdef0123456789abcdef")
	a := &api{Deps: Deps{SessionSecret: secret}}
	h := a.owner(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	shop := signSession(secret, kindShop, time.Now().Add(time.Hour))
	owner := signSession(secret, kindOwner, time.Now().Add(time.Minute))
	expired := signSession(secret, kindOwner, time.Now().Add(-time.Minute))

	for _, tc := range []struct {
		name, shop, owner string
		code              int
	}{
		{"nobody", "", "", http.StatusUnauthorized},
		{"staff", shop, "", http.StatusForbidden},
		{"staff copying their cookie", shop, shop, http.StatusForbidden},
		{"expired owner", shop, expired, http.StatusForbidden},
		{"owner without a shop session", "", owner, http.StatusUnauthorized},
		{"owner", shop, owner, http.StatusOK},
	} {
		r := httptest.NewRequest("POST", "/api/shop/menu", nil)
		if tc.shop != "" {
			r.AddCookie(&http.Cookie{Name: shopCookie, Value: tc.shop})
		}
		if tc.owner != "" {
			r.AddCookie(&http.Cookie{Name: ownerCookie, Value: tc.owner})
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Errorf("%s: got %d, want %d", tc.name, w.Code, tc.code)
		}
	}
}

// Every route that changes the menu, except "sold out", is the owner's.
func TestMenuChangesAreOwnerOnly(t *testing.T) {
	secret := []byte("0123456789abcdef0123456789abcdef")
	h := NewHandler(Deps{SessionSecret: secret, ShopPIN: "1234", OwnerPIN: "654321", Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
	shop := &http.Cookie{Name: shopCookie, Value: signSession(secret, kindShop, time.Now().Add(sessionTTL))} // fresh: not renewed by the calls below
	call := func(method, path, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.AddCookie(shop)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	for _, route := range [][2]string{
		{"POST", "/api/shop/menu"}, {"PUT", "/api/shop/menu/1"}, {"DELETE", "/api/shop/menu/1"},
		{"POST", "/api/shop/menu/1/restore"}, {"PUT", "/api/shop/menu-order"},
	} {
		if w := call(route[0], route[1], "{}"); w.Code != http.StatusForbidden {
			t.Errorf("%s %s with a staff session: got %d", route[0], route[1], w.Code)
		}
	}
	if w := call("POST", "/api/shop/owner", `{"pin":"1234"}`); w.Code != http.StatusUnauthorized {
		t.Errorf("the shop PIN must not unlock the owner's menu: %d", w.Code)
	}
	if w := call("POST", "/api/shop/owner", `{"pin":"654321"}`); w.Code != http.StatusNoContent || len(w.Result().Cookies()) != 1 {
		t.Errorf("owner PIN: got %d", w.Code)
	}
}
