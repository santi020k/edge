export interface NavItem {
  href: string;
  label: string;
}

export const primaryNavigation: readonly NavItem[] = [
  { href: "/quickstart/", label: "Quickstart" },
  { href: "/packages/", label: "Packages" },
  { href: "/boundaries/", label: "Boundaries" },
];
