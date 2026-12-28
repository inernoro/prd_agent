// 离线星轨和页面末帧共用极坐标。每颗星停在对应短轨的亮端，窗口尺寸只影响投影。
export function forEachStar(draw: (angle: number, radius: number, energy: number, tint: number) => void) {
  let seed = 72091;
  const random = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < 1380; i++) {
    draw(random() * 2 * Math.PI, Math.sqrt(random()) * 0.97, random() ** 5, random());
  }
}

// 静止时恰好覆盖视口，细星核对齐像素中心。只生成一张透明矢量图，无逐星节点或逐帧绘制。
export function starField(
  width: number,
  height: number,
  x: number,
  y: number,
  radius: number,
  rotation: number,
) {
  const stars: string[] = [];
  const turn = (rotation * Math.PI) / 180;
  forEachStar((angle, d, energy, tint) => {
    const sx = Math.floor(x + radius * d * Math.cos(angle + turn)) + 0.5;
    const sy = Math.floor(y + radius * d * Math.sin(angle + turn)) + 0.5;
    if (sx < 0 || sy < 0 || sx > width || sy > height) return;
    const color = tint < 0.25 ? '#ffe3bd' : tint < 0.74 ? '#c0dcff' : '#f4f5ff';
    const size = (0.52 + energy * 1.02).toFixed(2);
    const alpha = Math.min(1, 0.46 + 0.18 * tint + energy).toFixed(2);
    if (energy > 0.71) {
      const key = tint < 0.25 ? 'sun' : 'ice';
      stars.push(`<circle cx="${sx}" cy="${sy}" r="${energy > 0.88 ? 15 : 7}" fill="url(#${key})"/>`);
      if (energy > 0.88)
        stars.push(
          `<path transform="translate(${sx} ${sy})" d="M0 -12L.58 -.58 10 0 .58 .58 0 12 -.58 .58 -10 0 -.58 -.58Z" fill="${color}" opacity=".68"/>`,
        );
    }
    stars.push(
      `<circle cx="${sx}" cy="${sy}" r="${size}" fill="${energy > 0.78 ? 'white' : color}" opacity="${alpha}"/>`,
    );
  });
  const glow = (id: string, color: string) =>
    `<radialGradient id="${id}"><stop stop-color="${color}" stop-opacity=".52"/><stop offset=".23" stop-color="${color}" stop-opacity=".105"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs>${glow('ice', '#91bfff')}${glow('sun', '#ffc387')}</defs>${stars.join('')}</svg>`;
  return 'url("data:image/svg+xml,' + encodeURIComponent(svg).replaceAll('(', '%28').replaceAll(')', '%29') + '")';
}
