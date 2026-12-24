import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource/ibm-plex-sans-thai/thai-400.css'
import '@fontsource/ibm-plex-sans-thai/latin-400.css'
import '@fontsource/ibm-plex-sans-thai/thai-600.css'
import '@fontsource/ibm-plex-sans-thai/latin-600.css'
import './styles.css'
import CustomerPage from './CustomerPage'
import ShopPage from './ShopPage'

// Two screens, one bundle: /shop is the kitchen, everything else is the
// customer page opened from LINE.
const isShop = location.pathname.startsWith('/shop')

if (isShop) {
  // For putting the kitchen board on a tablet's home screen, where it can notify. Not on the customer page.
  for (const [rel, href] of [['manifest', '/shop.webmanifest'], ['apple-touch-icon', '/icon-180.png']]) {
    document.head.append(Object.assign(document.createElement('link'), { rel, href }))
  }
  document.title = 'จอครัว'
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>{isShop ? <ShopPage /> : <CustomerPage />}</StrictMode>,
)
