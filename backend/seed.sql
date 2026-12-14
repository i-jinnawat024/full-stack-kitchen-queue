-- Sample menu. Runs only when menu_items is empty, so it is safe to re-run.
-- prep_load = kitchen effort per portion (drinks are 0: they never fill a slot).
INSERT INTO menu_items (name, price_satang, daily_limit, options, sort_order, prep_load)
SELECT * FROM (VALUES
    ('กะเพราหมูกรอบ',  6000, NULL::int, ARRAY['ไม่เผ็ด', 'เผ็ดน้อย', 'เผ็ดมาก']::text[],  10, 1),
    ('ข้าวผัดกุ้ง',     7000, NULL::int, ARRAY['ไม่ใส่ต้นหอม', 'เพิ่มมะนาว']::text[],      20, 1),
    ('ต้มยำกุ้งน้ำข้น', 9000, 20,        ARRAY['ไม่เผ็ด', 'เผ็ดมาก']::text[],              30, 2),
    ('ข้าวมันไก่',      5000, 30,        ARRAY['เนื้อล้วน', 'ไม่เอาหนัง']::text[],          40, 1),
    ('ไข่ดาว',          1000, NULL::int, ARRAY['ไม่สุก', 'สุกมาก']::text[],                50, 0),
    ('ชาไทยเย็น',       3500, NULL::int, ARRAY['หวานน้อย', 'ไม่ใส่น้ำแข็ง']::text[],       60, 0)
) AS v(name, price_satang, daily_limit, options, sort_order, prep_load)
WHERE NOT EXISTS (SELECT 1 FROM menu_items);
