/* CDS 设计 · 自由画板与设计稿同库混排原型入口（挂载正式 ConsoleLayout + AppShell） */
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { ConsoleLayout } from '@/components/layout/AppShell';
import { DesignWorkspacePage } from '@/pages/DesignWorkspacePage';
import '@/index.css';
import type { DesignBoardEntry } from './data-design';
import { createBoardDemoWorkspace, createDemoBoards, DEMO_TIME, PROJECT_ID } from './fixtures';

declare global {
  interface Window {
    __CDS_SCREEN__?: string;
    __CDS_THEME__?: string;
  }
}

class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length() {
    return this.data.size;
  }
  clear() {
    this.data.clear();
  }
  getItem(key: string) {
    return this.data.has(key) ? this.data.get(key)! : null;
  }
  key(index: number) {
    return [...this.data.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
  setItem(key: string, value: string) {
    this.data.set(key, String(value));
  }
}

function installSandboxStorage() {
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    let usable = false;
    try {
      const s = window[name];
      s.setItem('__cds_probe', '1');
      s.removeItem('__cds_probe');
      usable = true;
    } catch {
      /* opaque sandbox origin */
    }
    if (!usable) {
      try {
        Object.defineProperty(window, name, { value: new MemoryStorage(), configurable: true });
      } catch {
        /* ignore */
      }
    }
  }
}

function installMocks() {
  installSandboxStorage();
  const realNow = Date.now.bind(Date);
  const fixedNow = Date.parse(DEMO_TIME);
  Date.now = () => fixedNow || realNow();

  const workspace = createBoardDemoWorkspace();
  let boards: DesignBoardEntry[] = createDemoBoards();
  const owner = {
    enabled: true,
    mode: 'basic',
    user: { id: 'u-lin', username: 'linlan', name: '林岚', isSystemOwner: true },
  };
  const projects = {
    projects: [
      { id: PROJECT_ID, name: 'MAP 平台', aliasName: 'MAP 平台' },
      { id: 'ops-console', name: '运维控制台' },
    ],
  };

  window.fetch = async (input, options) => {
    const requested = input instanceof Request ? input.url : String(input);
    const url = new URL(requested, 'https://preview.example.invalid/');
    const method = (options?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const name = url.pathname.replace(/^\/_cds(?=\/)/, '');
    const p = `/api/projects/${PROJECT_ID}`;

    if (name === `${p}/design/boards` && method === 'GET') {
      return new Response(JSON.stringify({ projectId: PROJECT_ID, boards }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (name === `${p}/design/boards` && method === 'POST') {
      try {
        const body = typeof options?.body === 'string' ? (JSON.parse(options.body) as DesignBoardEntry) : null;
        if (body?.id) boards = [body, ...boards.filter(b => b.id !== body.id)];
      } catch {
        /* ignore */
      }
      return new Response(JSON.stringify({ projectId: PROJECT_ID, ok: true }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (name.startsWith(`${p}/design/boards/`) && method === 'PUT') {
      try {
        const body = typeof options?.body === 'string' ? (JSON.parse(options.body) as DesignBoardEntry) : null;
        if (body?.id) boards = boards.map(b => (b.id === body.id ? body : b));
      } catch {
        /* ignore */
      }
      return new Response(JSON.stringify({ projectId: PROJECT_ID, ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'POST' && name === `${p}/design/viewed`) {
      return new Response(JSON.stringify({ projectId: PROJECT_ID, viewer: workspace.viewer }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (method === 'POST') {
      return new Response(JSON.stringify({ projectId: PROJECT_ID, reused: false, result: { ok: true } }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const fixed: Record<string, unknown> = {
      '/api/auth/status': owner,
      '/api/auth/public-status': { mode: 'basic', capabilities: { userManagement: true, userActivity: true } },
      '/api/instance-mode': { previewInstance: false },
      '/api/cluster/identity/status': { enabled: false },
      '/api/self-status': { ok: true },
      '/api/projects': projects,
      '/api/preview-access/notices': { notices: [] },
      '/api/design-review-notices': { notices: [] },
      '/cds-instances.json': {
        version: 1,
        instances: [{ id: 'primary', name: '主用实例', role: 'primary', url: 'https://console.example.org' }],
      },
    };
    if (name in fixed) {
      return new Response(JSON.stringify(fixed[name]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (name === `${p}/design` && url.searchParams.get('view') === 'control') {
      return new Response(
        JSON.stringify({ projectId: PROJECT_ID, items: [], shipping: undefined, activity: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (name === `${p}/design`) {
      return new Response(JSON.stringify({ ...workspace, boards }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (name === `${p}/design/reviewers`) {
      return new Response(
        JSON.stringify({ projectId: PROJECT_ID, reviewers: [{ id: 'u-lin', label: '林岚' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (name === `${p}/design/ways`) {
      return new Response(
        JSON.stringify({ projectId: PROJECT_ID, ways: [], judgeTypes: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  class PreviewEventSource extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readonly readyState = PreviewEventSource.CLOSED;
    close() {}
  }
  window.EventSource = PreviewEventSource as unknown as typeof EventSource;
}

const DEFAULT_ROUTE = `/design?project=${PROJECT_ID}`;

function resolveInitialRoute(): string {
  const raw = (window.location.hash || window.__CDS_SCREEN__ || '').replace(/^#/, '');
  if (raw.startsWith('/design')) return raw;
  return DEFAULT_ROUTE;
}

function HashBridge() {
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    const path = location.pathname + location.search;
    try {
      history.replaceState(null, '', window.location.pathname + window.location.search + '#' + path);
    } catch {
      /* sandboxed */
    }
  }, [location]);

  useEffect(() => {
    const onHash = () => {
      const next = window.location.hash.replace(/^#/, '');
      if (next.startsWith('/design') && next !== location.pathname + location.search) {
        navigate(next);
      }
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [location, navigate]);
  return null;
}

installMocks();
const queryTheme = new URLSearchParams(window.location.search).get('theme') ?? window.__CDS_THEME__;
const initialTheme = queryTheme === 'dark' ? 'dark' : 'light';
try {
  localStorage.setItem('cds_theme', initialTheme);
  sessionStorage.removeItem('cds_theme');
} catch {
  /* ignore */
}
document.documentElement.dataset.theme = initialTheme;
document.documentElement.style.colorScheme = initialTheme;

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <MemoryRouter initialEntries={[resolveInitialRoute()]}>
      <HashBridge />
      <Routes>
        <Route element={<ConsoleLayout />}>
          <Route path="/design" element={<DesignWorkspacePage />} />
          <Route path="*" element={<Navigate to={DEFAULT_ROUTE} replace />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}
