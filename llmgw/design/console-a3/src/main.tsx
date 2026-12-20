import './storage'
import { createRoot } from 'react-dom/client'
import { HashRouter, Routes, Route } from 'react-router-dom'
import '@fontsource-variable/plus-jakarta-sans'
import '@/theme.css'
import { ConsoleLayout } from '@/components/ConsoleLayout'
import { setThemePreference } from '@/lib/theme'
import { ModelsPage } from '@/pages/console-a3/ModelsPage'
import { ProvidersPage } from '@/pages/console-a3/ProvidersPage'
import { OverviewPage, ServiceKeysPage } from '@/pages/console-a3/OverviewKeys'
import './data-design'

const theme = new URLSearchParams(location.search).get('theme')
setThemePreference(theme === 'dark' ? 'dark' : 'light')

// 正式 ConsoleLayout 外壳 + 本稿的四个页面；其余正式页面不在本稿范围内。
createRoot(document.getElementById('root')!).render(
  <HashRouter>
    <Routes>
      <Route element={<ConsoleLayout />}>
        <Route path="/" element={<OverviewPage />} />
        <Route path="/models" element={<ModelsPage />} />
        <Route path="/platforms" element={<ProvidersPage />} />
        <Route path="/service-keys" element={<ServiceKeysPage />} />
        <Route path="*" element={<div className="a3-notice is-neutral" role="status">本稿演示概览、上游（供应方与上游模型）和接入密钥。请从侧栏返回这些页面。</div>} />
      </Route>
    </Routes>
  </HashRouter>
)
