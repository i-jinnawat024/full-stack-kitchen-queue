package httpapi

import (
	"net/http"
	"strconv"
	"time"

	"lineorder/internal/order"
	"lineorder/internal/store"
)

// ---- customer ----

func (a *api) listMenu(w http.ResponseWriter, r *http.Request) {
	items, err := a.Store.ListMenu(r.Context(), true)
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": orEmpty(items)})
}

// listSlots tells customers which pickup times they can choose. Capacity and
// exact load stay private; customers only see how many load units are left.
func (a *api) listSlots(w http.ResponseWriter, r *http.Request) {
	settings, slots, err := a.Store.ListSlots(r.Context(), false)
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	type customerSlot struct {
		Start     time.Time `json:"start"`
		Remaining int       `json:"remaining"`
		Available bool      `json:"available"`
	}
	out := make([]customerSlot, len(slots))
	for i, sl := range slots {
		out[i] = customerSlot{sl.Start, sl.Remaining, sl.Available}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"accepting_orders": settings.AcceptingOrders,
		"open_minute":      settings.OpenMinute,
		"close_minute":     settings.CloseMinute,
		"slots":            out,
	})
}

func (a *api) createOrder(w http.ResponseWriter, r *http.Request, userID string) {
	// The client makes a fresh key per cart. Sending the same key again
	// (double tap, retry after a timeout) returns the first order.
	key := r.Header.Get("Idempotency-Key")
	if len(key) < 8 || len(key) > 100 {
		writeError(w, http.StatusBadRequest, "idempotency_key", "missing or bad Idempotency-Key header")
		return
	}
	var body struct {
		Items    []order.CartLine `json:"items"`
		Note     string           `json:"note"`
		PickupAt time.Time        `json:"pickup_at"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	o, created, err := a.Orders.Create(r.Context(), order.CreateInput{
		LineUserID: userID, IdempotencyKey: key, Note: body.Note, PickupAt: body.PickupAt, Lines: body.Items,
	})
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	writeJSON(w, status, o)
}

func (a *api) myOrders(w http.ResponseWriter, r *http.Request, userID string) {
	list, err := a.Store.ListOrdersForUser(r.Context(), userID, 10)
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"orders": orEmpty(list)})
}

func (a *api) getOrder(w http.ResponseWriter, r *http.Request, userID string) {
	id, ok := orderID(w, r)
	if !ok {
		return
	}
	o, err := a.Store.GetOrder(r.Context(), id)
	if err == nil && o.LineUserID != userID {
		err = order.ErrNotFound // someone else's order looks exactly like a missing one
	}
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, o)
}

func (a *api) cancelOrder(w http.ResponseWriter, r *http.Request, userID string) {
	id, ok := orderID(w, r)
	if !ok {
		return
	}
	o, err := a.Orders.Transition(r.Context(), id, order.StatusCancelled,
		order.Actor{Kind: order.ActorCustomer, LineUserID: userID})
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, o)
}

// ---- shop ----

func (a *api) shopOrders(w http.ResponseWriter, r *http.Request) {
	list, err := a.Store.ListActiveOrders(r.Context())
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"orders": orEmpty(list)})
}

func (a *api) shopUpdateOrder(w http.ResponseWriter, r *http.Request) {
	id, ok := orderID(w, r)
	if !ok {
		return
	}
	var body struct {
		Status order.Status `json:"status"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	o, err := a.Orders.Transition(r.Context(), id, body.Status, order.Actor{Kind: order.ActorShop})
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, o)
}

func (a *api) shopMenu(w http.ResponseWriter, r *http.Request) {
	items, err := a.Store.ListMenu(r.Context(), false)
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": orEmpty(items)})
}

func (a *api) shopUpdateMenu(w http.ResponseWriter, r *http.Request) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "ไม่พบเมนู")
		return
	}
	var body struct {
		IsAvailable *bool `json:"is_available"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	if body.IsAvailable == nil {
		writeError(w, http.StatusBadRequest, "invalid", "is_available is required")
		return
	}
	m, err := a.Store.SetMenuAvailability(r.Context(), id, *body.IsAvailable)
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, m)
}

func (a *api) shopSettings(w http.ResponseWriter, r *http.Request) {
	settings, slots, err := a.Store.ListSlots(r.Context(), true)
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"settings": settings, "slots": orEmpty(slots)})
}

func (a *api) shopUpdateSettings(w http.ResponseWriter, r *http.Request) {
	var body struct {
		AcceptingOrders *bool `json:"accepting_orders"`
		SlotCapacity    *int  `json:"slot_capacity"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	if body.AcceptingOrders == nil && body.SlotCapacity == nil {
		writeError(w, http.StatusBadRequest, "invalid", "nothing to change")
		return
	}
	settings, err := a.Orders.UpdateSettings(r.Context(), store.SettingsPatch{
		AcceptingOrders: body.AcceptingOrders, SlotCapacity: body.SlotCapacity,
	})
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, settings)
}
