package line

// WebhookBody is what LINE POSTs to the webhook URL.
type WebhookBody struct {
	Destination string  `json:"destination"`
	Events      []Event `json:"events"`
}

type Event struct {
	Type            string        `json:"type"` // message, follow, unfollow, postback, ...
	WebhookEventID  string        `json:"webhookEventId"`
	ReplyToken      string        `json:"replyToken"`
	Timestamp       int64         `json:"timestamp"`
	Source          EventSource   `json:"source"`
	Message         *EventMessage `json:"message,omitempty"`
	DeliveryContext struct {
		IsRedelivery bool `json:"isRedelivery"`
	} `json:"deliveryContext"`
}

type EventSource struct {
	Type   string `json:"type"`
	UserID string `json:"userId"`
}

type EventMessage struct {
	Type string `json:"type"`
	Text string `json:"text"`
}
