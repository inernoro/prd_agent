import { cdsHoleImage } from '../shared/cds-hole.js';

// Waiting pages can appear before the application or its assets are reachable.
export const HOLE_ICON = `<link rel="icon" type="image/png" href="${cdsHoleImage}">`;
export const HOLE_CSS = `
.cds-black-hole{display:block;flex:none;animation:cds-hole-load 1.8s ease-in-out infinite}
@keyframes cds-hole-load{50%{transform:scale(.88) rotate(-10deg);opacity:.65}}
@media(prefers-reduced-motion:reduce){.cds-black-hole{animation:none}}
`;

export function buildHoleSvg(size: number): string {
  return `<svg class="cds-black-hole" width="${size}" height="${size}" viewBox="0 0 192 192" role="img" aria-label="CDS"><image width="192" height="192" href="${cdsHoleImage}"/></svg>`;
}
