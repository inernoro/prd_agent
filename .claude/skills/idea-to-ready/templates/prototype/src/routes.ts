// 页面注册表。业务页的 title 必须和 idea/03-pages.md 的「页面」一字不差，
// job 写这页服务的事（02-jobs.md 的编号）；模板自带页（登录、首页、设置、空状态、出错页）job 写 null。
// 新增页面先登记 03-pages.md，再在这里注册，否则会被门禁判为孤儿页面。
import type { ComponentType } from 'react';
import Home from './pages/Home';
import Login from './pages/Login';

export interface AppRoute {
  path: string;
  title: string;
  page: ComponentType;
  job: string | null;
}

export const routes: AppRoute[] = [
  { path: '/login', title: '登录', page: Login, job: null },
  { path: '/home', title: '首页', page: Home, job: null },
];
