/** Line icons. They only repeat the label beside them, so screen readers skip them. */
const PATHS = {
  // a pot with steam
  kitchen: 'M4 11h16v5a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4zM2 13h2M20 13h2M9 3.5c-1 1.2 1 2.3 0 3.5M15 3.5c-1 1.2 1 2.3 0 3.5',
  // fork and knife
  menu: 'M5 3v5a3 3 0 0 0 6 0V3M8 3v18M18 14V3c-2.5 1.5-3.5 4.5-3.5 8v3zM18 14v7',
  sales: 'M3 21h18M6 17v-5M12 17V4M18 17V8',
  // a shop front with its awning
  shop: 'M5 3h14l2 6a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0zM5 12v9h14v-9M10 21v-5h4v5',
  receipt: 'M5 3v18l2.5-2 2.5 2 2-2 2 2 2.5-2 2.5 2V3zM9 8h6M9 12h6',
  bell: 'M6 16v-5a6 6 0 0 1 12 0v5l2 2H4zM10 21h4M12 5V3',
  logout: 'M10 4H5v16h5M9.5 12H21M16.5 7.5 21 12l-4.5 4.5',
}

export function Icon({ name }: { name: keyof typeof PATHS }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  )
}
