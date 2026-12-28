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

const glow = (id: string, color: string) =>
  `<radialGradient id="${id}"><stop stop-color="${color}" stop-opacity=".52"/><stop offset=".23" stop-color="${color}" stop-opacity=".105"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient>`;
const defs = `<defs>${glow('ice', '#91bfff')}${glow('sun', '#ffc387')}</defs>`;
const dawnDefs = `<defs>${glow('ice', '#7176dc')}${glow('sun', '#d98138')}</defs>`;

function image(width: number, height: number, content: string, dawn: boolean) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${dawn ? dawnDefs : defs}${content}</svg>`;
  return 'url("data:image/svg+xml,' + encodeURIComponent(svg).replaceAll('(', '%28').replaceAll(')', '%29') + '")';
}

// 亮星沿用原来的光晕和落点。31px 容纳半径 15px 的光晕，中心仍对齐半像素。
export const glintSize = 31;

export function starField(
  width: number,
  height: number,
  x: number,
  y: number,
  radius: number,
  rotation: number,
  dawn: boolean,
) {
  const stars: string[] = [];
  const glints: { left: number; top: number; image: string }[] = [];
  const turn = (rotation * Math.PI) / 180;
  forEachStar((angle, d, energy, tint) => {
    const px = Math.floor(x + radius * d * Math.cos(angle + turn)) + 0.5;
    const py = Math.floor(y + radius * d * Math.sin(angle + turn)) + 0.5;
    if (px < 0 || py < 0 || px > width || py > height) return;
    // 昼夜共用同一组亮星，其余星点合成一张静态图。
    const bright = energy > 0.71;
    const twinkle = bright && glints.length < 18;
    const sx = twinkle ? glintSize / 2 : px;
    const sy = twinkle ? glintSize / 2 : py;
    const color = tint < 0.25 ? '#ffe3bd' : tint < 0.74 ? '#c0dcff' : '#f4f5ff';
    // 浅色页面用有色细点，亮星保留白芯和色边。星光之外的像素仍然透明。
    const rim = tint < 0.25 ? '#d37a2f' : tint < 0.74 ? '#627ccc' : '#8871c7';
    const outline = dawn && bright ? ` stroke="${rim}" stroke-width="1.1"` : '';
    const core = dawn && !bright ? rim : energy > 0.78 ? 'white' : color;
    const size = ((dawn && !bright ? 0.77 : 0.52) + energy * 1.02).toFixed(2);
    const alpha = Math.min(1, 0.46 + 0.18 * tint + energy).toFixed(2);
    let glyph = '';
    if (bright) {
      const key = tint < 0.25 ? 'sun' : 'ice';
      glyph = `<circle cx="${sx}" cy="${sy}" r="${energy > 0.88 ? 15 : 7}" fill="url(#${key})"/>`;
      if (energy > 0.88)
        glyph += `<path transform="translate(${sx} ${sy})" d="M0 -12L.58 -.58 10 0 .58 .58 0 12 -.58 .58 -10 0 -.58 -.58Z" fill="${dawn ? rim : color}" opacity=".68"/>`;
    }
    glyph += `<circle cx="${sx}" cy="${sy}" r="${size}" fill="${core}"${outline} opacity="${alpha}"/>`;
    if (twinkle) glints.push({ left: px - sx, top: py - sy, image: image(glintSize, glintSize, glyph, dawn) });
    else stars.push(glyph);
  });
  return { background: image(width, height, stars.join(''), dawn), glints };
}
