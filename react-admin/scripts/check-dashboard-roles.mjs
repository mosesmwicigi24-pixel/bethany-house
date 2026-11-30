// Exercise actual dashboard rendering with synthetic identities and data only.
// This does not verify production sessions, backend scope, or deployed code.
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { createServer as createHttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const cacheDir = mkdtempSync(join(tmpdir(), 'bethany-role-vite-'));
const vite = await createServer({ configFile: false, resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } }, esbuild: { jsx: 'automatic' }, cacheDir, optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: { server: createHttpServer() }, watch: null }, appType: 'custom' });
try {
  const { Dashboard, useAuthStore, api } = await vite.ssrLoadModule('/scripts/dashboard-role-fixture.ts');
  api.defaults.adapter = async () => { throw new Error('Synthetic simulation: network disabled'); };
  const profiles = [
    { name: 'super_admin', permissions: [], showSales: true, showTeam: true, link: '/reports' },
    { name: 'admin', permissions: ['reports.sales', 'reports.executive', 'attendance.view_team', 'production.view'], showSales: true, showTeam: true, link: '/reports' },
    { name: 'finance_manager', permissions: ['reports.sales', 'reports.executive', 'attendance.view_team'], showSales: true, showTeam: true, link: '/reports' },
    { name: 'accountant', permissions: ['reports.sales'], showSales: true, showTeam: false },
    { name: 'system_admin', permissions: ['attendance.view_team'], showSales: false, showTeam: true },
    { name: 'procurement_manager', permissions: ['procurement.view'], showSales: false, showTeam: false, link: '/procurement/purchase-orders' },
    { name: 'procurement_officer', permissions: ['procurement.view', 'inventory.view', 'reports.sales'], showSales: false, showTeam: false, link: '/procurement/goods-receipt' },
    { name: 'outlet_manager', permissions: ['reports.sales', 'pos.access', 'orders.view'], showSales: true, showTeam: false, link: '/pos' },
    { name: 'production_manager', permissions: ['production.view', 'production.manage_assignees', 'attendance.view_team'], showSales: false, showTeam: true, link: '/production/orders' },
    { name: 'pos_clerk', permissions: ['pos.access', 'orders.view'], showSales: false, showTeam: false, link: '/pos' },
    { name: 'tailor', permissions: ['production.worker', 'reports.sales'], showSales: false, showTeam: false },
    { name: 'customer_history_reader', permissions: [], showSales: false, showTeam: false },
    { name: 'stacked super_admin and pos_clerk', roles: ['super_admin', 'pos_clerk'], permissions: [], showSales: true, showTeam: true, link: '/reports' },
  ];
  for (const profile of profiles) {
    // Zustand's server snapshot reads getInitialState rather than the live store.
    Object.assign(useAuthStore.getInitialState(), { user: { first_name: 'Test', roles: (profile.roles ?? [profile.name]).map(name => ({ name })), permissions: profile.permissions } });
    const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
    client.setQueryData(['dashboard'], { stats: { today_sales: 0 }, alerts: [], recent_activity: [] });
    client.setQueryData(['dashboard-kpis', 7], { kpis: {} });
    client.setQueryData(['dashboard-sales-summary', 7], { summary: { total_revenue: 120, total_orders: 1 }, daily_breakdown: [] });
    client.setQueryData(['time-clock-status'], { active_entry: null, today_shift: null });
    client.setQueryData(['people-overview'], { now: { in_count: 0, in: [], late: [], absent: [], expected: [], on_leave: [] }, requests: { count: 0, items: [] }, period: null });
    const markup = renderToStaticMarkup(React.createElement(QueryClientProvider, { client }, React.createElement(MemoryRouter, null, React.createElement(Dashboard))));
    assert.equal(markup.includes('Sales (by order date)'), profile.showSales, `${profile.name}: sales visibility`);
    assert.equal(markup.includes('Your team now'), profile.showTeam, `${profile.name}: team visibility`);
    if (profile.link) assert.ok(markup.includes(`href="${profile.link}"`), `${profile.name}: ${profile.link} link`);
    if (profile.name === 'procurement_officer') assert.ok(!markup.includes('/procurement/grn'), 'procurement: old receipt route');
    if (!profile.permissions.includes('reports.executive') && profile.name !== 'super_admin' && !profile.roles?.includes('super_admin')) assert.ok(!markup.includes('Full reports'), `${profile.name}: restricted report link`);
    client.clear();
  }
  console.log(`Dashboard rendered for ${profiles.length} synthetic role profiles; visibility and selected navigation checks passed. Production scope was not tested.`);
} finally {
  await vite.close();
  rmSync(cacheDir, { recursive: true, force: true });
}
