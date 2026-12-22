package httpapi

import (
	"net/http"
	"strconv"
	"time"

	"lineorder/internal/order"
	"lineorder/internal/promptpay"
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
		"payment_methods":  a.paymentMethods(),
		"pay_within_secs":  int(a.PayWithin.Seconds()),
	})
}

// paymentMethods are the ways a customer may pay right now. PromptPay appears
// only when the shop has configured an account to receive it.
func (a *api) paymentMethods() []order.PaymentMethod {
	if a.PromptPayID == "" {
		return []order.PaymentMethod{order.PayAtPickup}
	}
	return []order.PaymentMethod{order.PayAtPickup, order.PayPromptPay}
}

// withQR fills in the PromptPay QR text for an order that is waiting for
// payment. It is built per response, never stored, so a changed PROMPTPAY_ID
// applies at once; and it is only for the customer's own screens.
func (a *api) withQR(o order.Order) order.Order {
	if o.Status == order.StatusPendingPayment && o.Payment == order.PayPromptPay && a.PromptPayID != "" {
		if p, err := promptpay.Payload(a.PromptPayID, o.TotalSatang); err == nil {
			o.PayQR = p
		} else {
			a.Log.Error("build promptpay payload", "order", o.ID, "err", err)
		}
	}
	return o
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
		Payment  string           `json:"payment_method"`        // "" = pay at pickup
		Expected *int64           `json:"expected_total_satang"` // the total on the confirm button
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	method := order.PaymentMethod(body.Payment)
	if method == order.PayPromptPay && a.PromptPayID == "" {
		writeError(w, http.StatusBadRequest, "invalid", "ร้านยังไม่เปิดรับโอนพร้อมเพย์")
		return
	}
	o, created, err := a.Orders.Create(r.Context(), order.CreateInput{
		LineUserID: userID, IdempotencyKey: key, Note: body.Note, PickupAt: body.PickupAt,
		Payment: method, PayWithin: a.PayWithin, Lines: body.Items, ExpectedTotal: body.Expected,
	})
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
		a.Metrics.OrderCreated(string(o.Payment))
	}
	writeJSON(w, status, a.withQR(o))
}

func (a *api) myOrders(w http.ResponseWriter, r *http.Request, userID string) {
	list, err := a.Store.ListOrdersForUser(r.Context(), userID, 10)
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	for i := range list {
		list[i] = a.withQR(list[i])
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
	writeJSON(w, http.StatusOK, a.withQR(o))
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

func (a *api) shopMarkSeen(w http.ResponseWriter, r *http.Request) {
	id, ok := orderID(w, r)
	if !ok {
		return
	}
	o, err := a.Orders.MarkSeen(r.Context(), id)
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
	writeJSON(w, http.StatusOK, map[string]any{"items": orEmpty(items), "is_owner": a.isOwner(r)})
}

func menuID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "ไม่พบเมนู")
		return 0, false
	}
	return id, true
}

// writeMenuItem answers with the changed dish, or with the error.
func (a *api) writeMenuItem(w http.ResponseWriter, r *http.Request, status int, m order.MenuItem, err error) {
	if err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	writeJSON(w, status, m)
}

func (a *api) ownerCreateMenu(w http.ResponseWriter, r *http.Request) {
	var in order.MenuInput
	if !decodeJSON(w, r, &in) {
		return
	}
	m, err := a.Store.CreateMenuItem(r.Context(), in)
	a.writeMenuItem(w, r, http.StatusCreated, m, err)
}

func (a *api) ownerUpdateMenu(w http.ResponseWriter, r *http.Request) {
	id, ok := menuID(w, r)
	if !ok {
		return
	}
	var in order.MenuInput
	if !decodeJSON(w, r, &in) {
		return
	}
	m, err := a.Store.UpdateMenuItem(r.Context(), id, in)
	a.writeMenuItem(w, r, http.StatusOK, m, err)
}

func (a *api) ownerDeleteMenu(w http.ResponseWriter, r *http.Request) {
	if id, ok := menuID(w, r); ok {
		m, err := a.Store.SetMenuDeleted(r.Context(), id, true)
		a.writeMenuItem(w, r, http.StatusOK, m, err)
	}
}

func (a *api) ownerRestoreMenu(w http.ResponseWriter, r *http.Request) {
	if id, ok := menuID(w, r); ok {
		m, err := a.Store.SetMenuDeleted(r.Context(), id, false)
		a.writeMenuItem(w, r, http.StatusOK, m, err)
	}
}

func (a *api) ownerReorderMenu(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs []int64 `json:"ids"`
	}
	if !decodeJSON(w, r, &body) {
		return
	}
	if err := a.Store.ReorderMenu(r.Context(), body.IDs); err != nil {
		a.writeDomainError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) shopUpdateMenu(w http.ResponseWriter, r *http.Request) {
	id, ok := menuID(w, r)
	if !ok {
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
	a.writeMenuItem(w, r, http.StatusOK, m, err)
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
