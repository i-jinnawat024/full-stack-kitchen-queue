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

createRoot(document.getElementById('root')!).render(
  <StrictMode>{isShop ? <ShopPage /> : <CustomerPage />}</StrictMode>,
)
