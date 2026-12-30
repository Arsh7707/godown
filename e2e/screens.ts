/** Every screen of the app, and who may open it (all roles when `only` is missing). */
import type { Seed } from "./fixtures";
import type { RoleName } from "./env";

export type Screen = { path: (s: Seed) => string; only?: RoleName[]; main?: boolean };

export const SCREENS: Screen[] = [
  { main: true, path: () => "/" },
  { main: true, path: () => "/order/new", only: ["owner", "staff"] },
  { main: true, path: () => "/dispatch/new", only: ["owner", "staff"] },
  { path: (s) => `/dispatch/new?order=${s.orderId}`, only: ["owner", "staff"] },
  { path: (s) => `/orders/${s.orderId}/edit`, only: ["owner", "staff"] },
  { main: true, path: () => "/orders" },
  { path: (s) => `/orders?item=${s.d4012}` },
  { main: true, path: () => "/pending" },
  { path: (s) => `/pending/party/${s.sharma}` },
  { main: true, path: () => "/dispatches" },
  { path: (s) => `/dispatches/${s.dispatchId}` },
  { path: (s) => `/orders/${s.orderId}` },
  { main: true, path: () => "/stock" },
  { path: (s) => `/stock/item/${s.d4012}` },
  { main: true, path: () => "/stock/in", only: ["owner", "staff"] },
  { path: () => "/stock/new-product", only: ["owner"] },
  { main: true, path: () => "/unmatched" },
  { main: true, path: () => "/history" },
  { main: true, path: () => "/inbox" },
  { main: true, path: () => "/firms" },
  { main: true, path: () => "/reports", only: ["owner", "viewer"] },
  { path: () => "/bills", only: ["owner", "viewer"] },
  { path: (s) => `/bills/${s.billId}`, only: ["owner", "viewer"] },
  { path: (s) => `/bills/${s.billId}/edit`, only: ["owner"] },
  { path: (s) => `/bills/new?dispatch=${s.unbilledDispatchId}`, only: ["owner"] },
  { main: true, path: () => "/activity", only: ["owner"] },
  { main: true, path: () => "/manage", only: ["owner"] },
  { main: true, path: () => "/manage/clients", only: ["owner"] },
  { path: (s) => `/manage/clients/${s.sharma}`, only: ["owner"] },
  { main: true, path: () => "/manage/items", only: ["owner"] },
  { path: (s) => `/manage/items/${s.d4012}`, only: ["owner"] },
  { path: () => "/manage/team", only: ["owner"] },
  { path: () => "/manage/company", only: ["owner"] },
  { path: () => "/manage/import", only: ["owner"] },
];
