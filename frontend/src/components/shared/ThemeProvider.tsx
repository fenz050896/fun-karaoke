'use client'

import {
  createContext,
  useContext,
  useSyncExternalStore,
  useEffect,
  type ReactNode,
} from 'react'

type Theme = 'light' | 'dark' | 'system'
type ResolvedTheme = 'light' | 'dark'

interface ThemeContextValue {
  theme: Theme
  resolved: ResolvedTheme
  setTheme: (t: Theme) => void
  toggleTheme: () => void
}

const ThemeContext = createContext<ThemeContextValue | null>(null)

function subscribe(notify: () => void) {
  const media = window.matchMedia('(prefers-color-scheme: dark)')
  media.addEventListener('change', notify)
  window.addEventListener('storage', notify)
  window.addEventListener('themechange', notify)
  return () => {
    media.removeEventListener('change', notify)
    window.removeEventListener('storage', notify)
    window.removeEventListener('themechange', notify)
  }
}

function getStoredTheme(): Theme {
  const value = localStorage.getItem('theme')
  return value === 'light' || value === 'dark' ? value : 'system'
}

function getResolvedTheme(): ResolvedTheme {
  const theme = getStoredTheme()
  if (theme !== 'system') return theme
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function setTheme(theme: Theme) {
  localStorage.setItem('theme', theme)
  window.dispatchEvent(new Event('themechange'))
}

export function useTheme() {
  const ctx = useContext(ThemeContext)
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider')
  return ctx
}

export default function ThemeProvider({ children }: { children: ReactNode }) {
  const theme = useSyncExternalStore<Theme>(subscribe, getStoredTheme, () => 'system')
  const resolved = useSyncExternalStore<ResolvedTheme>(subscribe, getResolvedTheme, () => 'dark')
  const toggleTheme = () => setTheme(resolved === 'dark' ? 'light' : 'dark')

  useEffect(() => {
    document.documentElement.classList.toggle('dark', resolved === 'dark')
  }, [resolved])

  return (
    <ThemeContext.Provider value={{ theme, resolved, setTheme, toggleTheme }}>
      {children}
    </ThemeContext.Provider>
  )
}
