package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"lineorder/internal/order"
)

type errorBody struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code, msg string) {
	if rec, ok := w.(interface{ setErrCode(string) }); ok {
		rec.setErrCode(code)
	}
	var b errorBody
	b.Error.Code, b.Error.Message = code, msg
	writeJSON(w, status, b)
}

// decodeJSON reads at most 64 KB and rejects unknown fields, so typos in a
// client show up as errors instead of being silently ignored.
func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeError(w, http.StatusBadRequest, "bad_json", "ข้อมูลที่ส่งมาไม่ถูกต้อง")
		return false
	}
	return true
}

// writeDomainError maps domain errors to HTTP status codes in one place.
func (a *api) writeDomainError(w http.ResponseWriter, r *http.Request, err error) {
	var ve *order.ValidationError
	var so *order.SoldOutError
	var price *order.PriceChangedError
	var closed *order.ClosedError
	var unavailable *order.SlotUnavailableError
	var full *order.SlotFullError
	var tooMany *order.TooManyUnpaidError
	switch {
	case errors.As(err, &ve):
		writeError(w, http.StatusBadRequest, "invalid", ve.Msg)
	case errors.As(err, &so):
		writeError(w, http.StatusConflict, "sold_out", so.Error())
	case errors.As(err, &price):
		writeError(w, http.StatusConflict, "price_changed", price.Error())
	case errors.As(err, &closed):
		writeError(w, http.StatusConflict, "closed", closed.Error())
	case errors.As(err, &unavailable):
		writeError(w, http.StatusConflict, "slot_unavailable", unavailable.Error())
	case errors.As(err, &full):
		writeError(w, http.StatusConflict, "slot_full", full.Error())
	case errors.As(err, &tooMany):
		writeError(w, http.StatusConflict, "too_many_unpaid", tooMany.Error())
	case errors.Is(err, order.ErrNotFound):
		writeError(w, http.StatusNotFound, "not_found", "ไม่พบรายการ")
	case errors.Is(err, order.ErrInvalidTransition):
		writeError(w, http.StatusConflict, "invalid_transition", "เปลี่ยนสถานะนี้ไม่ได้แล้ว (อาจมีคนเปลี่ยนไปก่อน)")
	default:
		a.Log.Error("request failed", "path", r.URL.Path, "err", err)
		writeError(w, http.StatusInternalServerError, "internal", "เกิดข้อผิดพลาด ลองใหม่อีกครั้ง")
	}
}

// orderID reads {id} from the path; bad UUIDs are reported as not found.
func orderID(w http.ResponseWriter, r *http.Request) (string, bool) {
	id := r.PathValue("id")
	if _, err := uuid.Parse(id); err != nil {
		writeError(w, http.StatusNotFound, "not_found", "ไม่พบรายการ")
		return "", false
	}
	return id, true
}

func orEmpty[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}
