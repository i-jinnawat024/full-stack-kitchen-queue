package nlorder

import "lineorder/internal/order"

// The same dishes as backend/seed.sql, with fixed ids.
func testMenu() []order.MenuItem {
	zero := 0
	return []order.MenuItem{
		{ID: 1, Name: "กะเพราหมูกรอบ", PriceSatang: 6000, IsAvailable: true, Options: []string{"ไม่เผ็ด", "เผ็ดน้อย", "เผ็ดมาก"}},
		{ID: 2, Name: "ข้าวผัดกุ้ง", PriceSatang: 7000, IsAvailable: true, Options: []string{"ไม่ใส่ต้นหอม", "เพิ่มมะนาว"}},
		{ID: 3, Name: "ต้มยำกุ้งน้ำข้น", PriceSatang: 9000, IsAvailable: true, Options: []string{"ไม่เผ็ด", "เผ็ดมาก"}},
		{ID: 4, Name: "ข้าวมันไก่", PriceSatang: 5000, IsAvailable: true, Remaining: &zero, Options: []string{"เนื้อล้วน", "ไม่เอาหนัง"}}, // sold out today
		{ID: 5, Name: "ไข่ดาว", PriceSatang: 1000, IsAvailable: true, Options: []string{"ไม่สุก", "สุกมาก"}},
		{ID: 6, Name: "ชาไทยเย็น", PriceSatang: 3500, IsAvailable: true, Options: []string{"หวานน้อย", "ไม่ใส่น้ำแข็ง"}},
	}
}
