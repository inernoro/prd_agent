import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// base 用相对路径：构建出的静态目录放进画板画框或任意子路径预览都能打开。
export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
});
