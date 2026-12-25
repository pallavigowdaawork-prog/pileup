import { createRoot } from 'react-dom/client'
import App from './App.tsx'
import Recorded from './Recorded.tsx'
import { RECORDED } from './recorded.ts'
import './style.css'

createRoot(document.getElementById('root')!).render(RECORDED ? <Recorded /> : <App />)
