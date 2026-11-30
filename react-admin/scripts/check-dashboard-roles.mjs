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
    const workdayTabs = markup.match(/<div role="tablist" aria-label="Your workday"[^>]*>(.*?)<\/div>/)?.[1];
    if (profile.showTeam) {
      assert.ok(workdayTabs, `${profile.name}: workday tabs are available`);
      assert.equal((workdayTabs.match(/role="tab"/g) ?? []).length, 3, `${profile.name}: three workday choices`);
      assert.ok(workdayTabs.includes('Your day') && workdayTabs.includes('Your team') && workdayTabs.includes('Needs you'), `${profile.name}: meaningful workday labels`);
      assert.equal((workdayTabs.match(/aria-selected="true"/g) ?? []).length, 1, `${profile.name}: one selected workday tab`);
    } else {
      assert.equal(workdayTabs, undefined, `${profile.name}: team-only tabs are not exposed`);
    }
    if (profile.link) assert.ok(markup.includes(`href="${profile.link}"`), `${profile.name}: ${profile.link} link`);
    if (profile.name === 'procurement_officer') assert.ok(!markup.includes('/procurement/grn'), 'procurement: old receipt route');
    if (!profile.permissions.includes('reports.executive') && profile.name !== 'super_admin' && !profile.roles?.includes('super_admin')) assert.ok(!markup.includes('Full reports'), `${profile.name}: restricted report link`);
    client.clear();
  }
  // The dashboard is rendered with fake in-memory query states. React SSR does
  // not execute events; these checks confirm warning/retry presentation, not a
  // successful network retry or production accounting reconciliation.
  Object.assign(useAuthStore.getInitialState(), { user: { first_name: 'Test', roles: [{ name: 'super_admin' }], permissions: [] } });
  const renderSales = (response, failed = false, alerts = []) => {
    const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false, retryOnMount: false } } });
    client.setQueryData(['dashboard'], { stats: {}, alerts, recent_activity: [] });
    client.setQueryData(['time-clock-status'], { active_entry: null, today_shift: null });
    const key = ['dashboard-sales-summary', 7];
    if (response !== undefined) client.setQueryData(key, response);
    if (failed) {
      const query = client.getQueryCache().find({ queryKey: key }) ?? client.getQueryCache().build(client, { queryKey: key });
      query.setState({ status: 'error', error: new Error('Synthetic request failure'), fetchStatus: 'idle' });
    }
    const html = renderToStaticMarkup(React.createElement(QueryClientProvider, { client }, React.createElement(MemoryRouter, null, React.createElement(Dashboard))));
    client.clear();
    return html;
  };
  const salesValue = html => {
    const salesCard = html.slice(html.indexOf('Sales (by order date)'));
    const match = salesCard.match(/<p class="text-3xl[^"]*">([^<]*)<\/p>/);
    assert.ok(match, 'sales amount must render');
    return match[1];
  };
  const response = value => ({ summary: { total_revenue: value, total_orders: 1 }, daily_breakdown: [] });
  assert.equal(salesValue(renderSales(response(0))), 'KES 0', 'zero is a real amount');
  assert.equal(salesValue(renderSales(response('0'))), 'KES 0', 'numeric string zero is a real amount');
  assert.equal(salesValue(renderSales(response('125'))), 'KES 125', 'numeric-string amount is preserved');
  for (const invalid of [undefined, null, '', '   ', 'not-a-number', 'Infinity', Infinity, NaN, false, true, {}, []]) {
    assert.equal(salesValue(renderSales(response(invalid))), '—', `invalid or missing amount ${String(invalid)} is unavailable`);
  }
  const salesDetails = summary => {
    const html = renderSales({ summary, daily_breakdown: [] });
    const start = html.indexOf('Sales (by order date)');
    const end = html.indexOf('aria-label="Sales trend', start);
    assert.ok(start >= 0 && end > start, 'sales detail card must render');
    return html.slice(start, end).replace(/<[^>]*>/g, '');
  };
  const zeroDetails = salesDetails({ total_revenue: 0, total_orders: 0, total_collected: 0, avg_order_value: 0 });
  assert.ok(zeroDetails.includes('0 orders'), 'zero orders must be visible');
  assert.ok(zeroDetails.includes('avg KES 0'), 'zero average must be visible');
  assert.ok(zeroDetails.includes('Collected KES 0'), 'zero collected must be visible');
  for (const invalid of [undefined, null, '', '  ', 'not-a-number', Infinity, NaN, false, {}, []]) {
    const details = salesDetails({ total_revenue: invalid, total_orders: invalid, total_collected: invalid, avg_order_value: invalid });
    assert.ok(details.includes('— orders'), `invalid order count ${String(invalid)} is unavailable`);
    assert.ok(details.includes('avg —'), `invalid average ${String(invalid)} is unavailable`);
    assert.ok(details.includes('Collected —'), `invalid collected amount ${String(invalid)} is unavailable`);
    assert.ok(!details.includes('NaN'), 'invalid summary must not render NaN');
  }
  assert.ok(salesDetails({ total_revenue: 120, total_orders: 2 }).includes('avg KES 60'), 'average derives from valid revenue and positive orders');
  assert.ok(salesDetails({ total_revenue: 0, total_orders: 2 }).includes('avg KES 0'), 'zero revenue can produce zero average');
  assert.ok(salesDetails({ total_revenue: 120, total_orders: 2, avg_order_value: 'invalid' }).includes('avg KES 60'), 'invalid supplied average can fall back to valid totals');
  assert.ok(salesDetails({ total_orders: 2 }).includes('avg —'), 'missing revenue cannot produce an average');
  assert.ok(salesDetails({ total_revenue: 'invalid', total_orders: 2 }).includes('avg —'), 'invalid revenue cannot produce an average');
  assert.ok(salesDetails({ total_revenue: 120, total_orders: 0 }).includes('avg —'), 'zero orders cannot be used as a divisor');
  assert.ok(salesDetails({ total_revenue: 120, total_orders: 'invalid' }).includes('avg —'), 'invalid orders cannot be used as a divisor');
  for (const invalidCount of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const details = salesDetails({ total_revenue: 120, total_orders: invalidCount });
    assert.ok(details.includes('— orders'), `invalid order count ${invalidCount} is unavailable`);
    assert.ok(details.includes('avg —'), `invalid order count ${invalidCount} cannot produce an average`);
  }
  assert.ok(salesDetails({ avg_order_value: '20' }).includes('avg KES 20'), 'a valid supplied average does not require fallback totals');
  const channelDetails = summary => {
    const html = renderSales({ summary, daily_breakdown: [] });
    const start = html.indexOf('Channel split');
    const end = html.indexOf('<a ', start);
    assert.ok(start >= 0 && end > start, 'channel split card must render');
    return html.slice(start, end).replace(/<[^>]*>/g, '');
  };
  const emptyBuckets = { till_revenue: 0, till_count: 0, web_revenue: 0, web_count: 0, chat_revenue: 0, chat_count: 0, quoted_revenue: 0, quoted_count: 0 };
  const missingChannels = channelDetails({});
  assert.ok(missingChannels.includes('Channel breakdown is temporarily unavailable.'), 'missing channel fields are unavailable');
  assert.ok(!missingChannels.includes('No sales in this period.'), 'missing channel fields do not imply no sales');
  assert.ok(!missingChannels.includes('0 orders'), 'missing channel fields do not imply zero orders');
  const missingOne = { ...emptyBuckets };
  delete missingOne.quoted_count;
  assert.ok(channelDetails(missingOne).includes('Channel breakdown is temporarily unavailable.'), 'one missing channel field invalidates the breakdown');
  for (const invalid of [undefined, null, '', '  ', 'malformed', Infinity, NaN, false, {}, []]) {
    for (const field of ['till_revenue', 'web_count']) {
      const text = channelDetails({ ...emptyBuckets, [field]: invalid });
      assert.ok(text.includes('Channel breakdown is temporarily unavailable.'), `invalid ${field} is unavailable`);
      assert.ok(!text.includes('No sales in this period.'), `invalid ${field} does not imply no sales`);
      assert.ok(!text.includes('NaN'), `invalid ${field} does not render NaN`);
    }
  }
  for (const invalidCount of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.ok(channelDetails({ ...emptyBuckets, web_count: invalidCount }).includes('Channel breakdown is temporarily unavailable.'), 'channel order counts must be nonnegative safe integers');
  }
  const zeroChannels = channelDetails({ ...emptyBuckets, total_revenue: 0, total_orders: 0 });
  assert.ok(zeroChannels.includes('No sales in this period.'), 'zero buckets and zero summary show no sales');
  const missingSummary = channelDetails(emptyBuckets);
  assert.ok(missingSummary.includes('No channel activity reported.'), 'zero buckets and missing summary show neutral wording');
  assert.ok(!missingSummary.includes('No sales in this period.'), 'missing summary does not prove no sales');
  for (const totals of [{ total_revenue: 100, total_orders: 0 }, { total_revenue: 0, total_orders: 1 }, { total_revenue: -10 }, { total_orders: 1 }]) {
    const inconsistent = channelDetails({ ...emptyBuckets, ...totals });
    assert.ok(inconsistent.includes('Channel breakdown is inconsistent with the sales summary.'), 'nonzero summary contradicting empty buckets is reported');
    assert.ok(!inconsistent.includes('No sales in this period.'), 'contradictory totals do not claim no sales');
  }
  for (const totals of [{ total_revenue: 0 }, { total_orders: 0 }, { total_revenue: 'invalid', total_orders: 0 }, { total_revenue: 0, total_orders: 'invalid' }]) {
    assert.ok(channelDetails({ ...emptyBuckets, ...totals }).includes('No channel activity reported.'), 'missing or invalid total uses neutral wording');
  }
  const freeOrders = channelDetails({ ...emptyBuckets, till_count: 2 });
  assert.ok(!freeOrders.includes('No sales in this period.'), 'zero-revenue orders are still orders');
  assert.ok(freeOrders.includes('Percentage share is unavailable for these channel totals.'), 'zero total cannot produce a meaningful percentage');
  assert.ok(freeOrders.includes('Till') && freeOrders.includes('KES 0') && freeOrders.includes('2 orders'), 'zero-revenue channel retains counts');
  const negativeChannel = channelDetails({ ...emptyBuckets, till_revenue: 120, till_count: 1, web_revenue: -20, web_count: 1 });
  assert.ok(negativeChannel.includes('Percentage share is unavailable for these channel totals.'), 'negative channel cannot produce a misleading pie');
  const paidChannels = channelDetails({ ...emptyBuckets, till_revenue: '120', till_count: '2' });
  assert.ok(paidChannels.includes('Till') && paidChannels.includes('KES 120') && paidChannels.includes('2 orders') && paidChannels.includes('100%'), 'valid channel values still render');
  assert.ok(!paidChannels.includes('temporarily unavailable'), 'valid channel values are available');
  const alertMarkup = renderSales(response(125), false, [
    { type: 'warning', icon: 'payment', message: '3 payments need approval', action_label: 'Review', action_url: '/approvals' },
    { type: 'danger', icon: 'production', message: '2 production orders are overdue', action_label: 'View', action_url: '/production' },
    { type: 'warning', icon: 'stock', message: '4 products are running low', action_label: 'View', action_url: '/inventory/low-stock' },
  ]);
  const alertTabs = alertMarkup.match(/<div role="tablist" aria-label="Choose an alert"[^>]*>(.*?)<\/div>/)?.[1];
  assert.ok(alertTabs, 'mobile alert choices are available');
  assert.equal((alertTabs.match(/role="tab"/g) ?? []).length, 3, 'three alert choices render');
  assert.ok(alertTabs.includes('Payments') && alertTabs.includes('Production') && alertTabs.includes('Stock'), 'alert labels identify their subject');
  assert.equal((alertTabs.match(/aria-selected="true"/g) ?? []).length, 1, 'exactly one alert is selected');
  assert.ok(alertTabs.includes('Urgent: 2 production orders are overdue'), 'urgent alert retains its accessible label');
  const trendMarkup = renderSales({ summary: { total_revenue: 0, total_orders: 1 }, daily_breakdown: [
    { date: '2026-11-28', revenue: 0 }, { date: '2026-11-29', revenue: -120 }, { date: '2026-11-30', revenue: 'invalid' },
  ] });
  assert.ok(trendMarkup.includes('Sales trend for 7 days: daily sales by order date'), 'sales bar chart has an accessible description');
  assert.ok(trendMarkup.includes('View daily sales as text'), 'daily chart offers a text alternative');
  const trendText = trendMarkup.slice(trendMarkup.indexOf('View daily sales as text'), trendMarkup.indexOf('</details>', trendMarkup.indexOf('View daily sales as text'))).replace(/<[^>]*>/g, '');
  assert.ok(trendText.includes('2026-11-28: KES 0'), 'text trend preserves a real zero');
  assert.ok(trendText.includes('2026-11-29: KES -120'), 'text trend preserves negative sales');
  assert.ok(trendText.includes('2026-11-30: Unavailable'), 'text trend labels invalid values unavailable');
  const initialFailure = renderSales(undefined, true);
  assert.ok(initialFailure.includes('Sales summary is temporarily unavailable.'), 'initial failure explains missing data');
  assert.ok(initialFailure.includes('Try again'), 'initial failure offers a retry');
  assert.ok(!initialFailure.includes('Sales (by order date)'), 'initial failure hides nonexistent summary');
  const cachedFailure = renderSales(response(125), true);
  assert.equal(salesValue(cachedFailure), 'KES 125', 'cached data remains visible after failure');
  assert.ok(cachedFailure.includes('Showing the last available sales summary. The latest update could not be loaded.'), 'failed refresh reports stale data');
  assert.ok(cachedFailure.includes('Try again'), 'failed refresh offers a retry');
  console.log(`Dashboard rendered for ${profiles.length} synthetic role profiles; visibility, selected navigation and sales error/value checks passed. Production scope was not tested.`);
} finally {
  await vite.close();
  rmSync(cacheDir, { recursive: true, force: true });
}
