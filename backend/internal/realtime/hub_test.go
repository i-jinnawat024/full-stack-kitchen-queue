package realtime

import (
	"context"
	"testing"
	"time"
)

func startHub(t *testing.T) (*Hub, context.CancelFunc) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h := NewHub()
	go h.Run(ctx)
	t.Cleanup(cancel)
	return h, cancel
}

func recv(t *testing.T, c <-chan Event) Event {
	t.Helper()
	select {
	case e := <-c:
		return e
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for event")
		return Event{}
	}
}

func TestPublishReachesEverySubscriber(t *testing.T) {
	h, _ := startHub(t)
	a, unsubA := h.Subscribe()
	b, unsubB := h.Subscribe()
	defer unsubA()
	defer unsubB()

	h.Publish(Event{Type: "order.created", OrderNo: "001"})
	if recv(t, a).OrderNo != "001" || recv(t, b).OrderNo != "001" {
		t.Fatal("both screens should get the event")
	}
}

func TestSlowSubscriberDoesNotBlockOthers(t *testing.T) {
	h, _ := startHub(t)
	_, unsubSlow := h.Subscribe() // never reads
	defer unsubSlow()
	fast, unsubFast := h.Subscribe()
	defer unsubFast()

	const n = subscriberBuffer * 3
	got := make(chan int)
	go func() {
		count := 0
		for range n {
			<-fast
			count++
		}
		got <- count
	}()

	done := make(chan struct{})
	go func() {
		for i := range n {
			h.Publish(Event{OrderNo: string(rune('A' + i%26))})
			// Give the fast reader a chance, so only the slow one drops.
			time.Sleep(time.Millisecond)
		}
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Publish blocked because of a slow subscriber")
	}
	if c := <-got; c != n {
		t.Fatalf("fast subscriber got %d of %d events", c, n)
	}
	if h.Dropped() < n-subscriberBuffer {
		t.Fatalf("expected the slow subscriber to drop at least %d, dropped %d", n-subscriberBuffer, h.Dropped())
	}
}

func TestShutdownClosesSubscribers(t *testing.T) {
	h, cancel := startHub(t)
	c, unsub := h.Subscribe()
	cancel()
	select {
	case _, ok := <-c:
		if ok {
			t.Fatal("expected closed channel")
		}
	case <-time.After(time.Second):
		t.Fatal("subscriber channel was not closed on shutdown")
	}
	unsub()            // must not panic or block after shutdown
	h.Publish(Event{}) // must not block after shutdown
	if c2, _ := h.Subscribe(); c2 == nil {
		t.Fatal("Subscribe after shutdown should return a closed channel")
	}
}

func TestUnsubscribeTwiceIsSafe(t *testing.T) {
	h, _ := startHub(t)
	_, unsub := h.Subscribe()
	unsub()
	unsub()
}

func TestSubscribersCount(t *testing.T) {
	h, _ := startHub(t)
	waitFor := func(want int64) {
		t.Helper()
		deadline := time.Now().Add(time.Second)
		for h.Subscribers() != want {
			if time.Now().After(deadline) {
				t.Fatalf("subscribers = %d, want %d", h.Subscribers(), want)
			}
			time.Sleep(time.Millisecond)
		}
	}
	_, stop1 := h.Subscribe()
	_, stop2 := h.Subscribe()
	waitFor(2)
	stop1()
	waitFor(1)
	stop2()
	waitFor(0)
}
