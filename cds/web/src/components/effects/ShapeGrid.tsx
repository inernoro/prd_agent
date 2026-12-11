import { useEffect, useRef } from 'react';
import './ShapeGrid.css';

type ShapeGridDirection = 'diagonal' | 'up' | 'right' | 'down' | 'left';
type ShapeGridShape = 'square' | 'hexagon' | 'circle' | 'triangle';

export interface ShapeGridProps {
  direction?: ShapeGridDirection;
  speed?: number;
  borderColor?: string;
  squareSize?: number;
  size?: number;
  hoverFillColor?: string;
  shape?: ShapeGridShape;
  hoverTrailAmount?: number;
  className?: string;
}

export default function ShapeGrid({
  direction = 'diagonal',
  speed = 0.18,
  borderColor = 'hsl(var(--foreground) / 0.08)',
  squareSize = 38,
  size,
  hoverFillColor = 'hsl(var(--foreground) / 0.045)',
  shape = 'square',
  hoverTrailAmount = 0,
  className = '',
}: ShapeGridProps): JSX.Element {
  const resolvedSquareSize = size ?? squareSize;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const requestRef = useRef<number | null>(null);
  const gridOffset = useRef({ x: 0, y: 0 });
  const hoveredSquare = useRef<{ x: number; y: number } | null>(null);
  const trailCells = useRef<Array<{ x: number; y: number }>>([]);
  const cellOpacities = useRef(new Map<string, number>());

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const isHex = shape === 'hexagon';
    const isTri = shape === 'triangle';
    const hexHoriz = resolvedSquareSize * 1.5;
    const hexVert = resolvedSquareSize * Math.sqrt(3);

    const resizeCanvas = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(canvas.offsetWidth * dpr));
      canvas.height = Math.max(1, Math.floor(canvas.offsetHeight * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    // 两列一行正好覆盖交错蜂窝的一个周期。复用纹理，逐帧只画有悬停效果的格子。
    const hex = new Path2D();
    if (isHex) {
      for (let i = 0; i < 6; i += 1) {
        const angle = (Math.PI / 3) * i;
        hex.lineTo(resolvedSquareSize * Math.cos(angle), resolvedSquareSize * Math.sin(angle));
      }
      hex.closePath();
    }
    const createHexPattern = () => {
      const tile = document.createElement('canvas');
      tile.width = Math.ceil(4 * hexHoriz);
      tile.height = Math.ceil(2 * hexVert);
      const pen = tile.getContext('2d');
      if (!pen) return null;
      pen.scale(tile.width / (2 * hexHoriz), tile.height / hexVert);
      pen.strokeStyle = borderColor;
      for (let col = 0; col <= 2; col += 1) {
        for (let row = 0; row <= 1; row += 1) {
          pen.save();
          pen.translate(col * hexHoriz, (row + (col % 2) / 2) * hexVert);
          pen.stroke(hex);
          pen.restore();
        }
      }
      const pattern = ctx.createPattern(tile, 'repeat');
      pattern?.setTransform(new DOMMatrix().scale(2 * hexHoriz / tile.width, hexVert / tile.height));
      return pattern;
    };
    const hexPattern = isHex ? createHexPattern() : null;

    const drawCircle = (cx: number, cy: number, tileSize: number) => {
      ctx.beginPath();
      ctx.arc(cx, cy, tileSize / 2, 0, Math.PI * 2);
      ctx.closePath();
    };

    const drawTriangle = (cx: number, cy: number, tileSize: number, flip: boolean) => {
      ctx.beginPath();
      if (flip) {
        ctx.moveTo(cx, cy + tileSize / 2);
        ctx.lineTo(cx + tileSize / 2, cy - tileSize / 2);
        ctx.lineTo(cx - tileSize / 2, cy - tileSize / 2);
      } else {
        ctx.moveTo(cx, cy - tileSize / 2);
        ctx.lineTo(cx + tileSize / 2, cy + tileSize / 2);
        ctx.lineTo(cx - tileSize / 2, cy + tileSize / 2);
      }
      ctx.closePath();
    };

    const updateCellOpacities = () => {
      const targets = new Map<string, number>();

      if (hoveredSquare.current) {
        targets.set(`${hoveredSquare.current.x},${hoveredSquare.current.y}`, 1);
      }

      if (hoverTrailAmount > 0) {
        for (let i = 0; i < trailCells.current.length; i += 1) {
          const t = trailCells.current[i];
          const key = `${t.x},${t.y}`;
          if (!targets.has(key)) {
            targets.set(key, (trailCells.current.length - i) / (trailCells.current.length + 1));
          }
        }
      }

      for (const [key] of targets) {
        if (!cellOpacities.current.has(key)) {
          cellOpacities.current.set(key, 0);
        }
      }

      for (const [key, opacity] of cellOpacities.current) {
        const target = targets.get(key) || 0;
        const next = opacity + (target - opacity) * 0.15;
        if (next < 0.005) {
          cellOpacities.current.delete(key);
        } else {
          cellOpacities.current.set(key, next);
        }
      }
    };

    const drawGrid = () => {
      const width = canvas.offsetWidth;
      const height = canvas.offsetHeight;
      ctx.clearRect(0, 0, width, height);

      if (isHex) {
        const colShift = Math.floor(gridOffset.current.x / hexHoriz);
        const offsetX = ((gridOffset.current.x % hexHoriz) + hexHoriz) % hexHoriz;
        const offsetY = ((gridOffset.current.y % hexVert) + hexVert) % hexVert;
        for (const [key, alpha] of cellOpacities.current) {
          const [col, row] = key.split(',').map(Number);
          ctx.save();
          ctx.translate(col * hexHoriz + offsetX, row * hexVert + ((col + colShift) % 2 !== 0 ? hexVert / 2 : 0) + offsetY);
          ctx.globalAlpha = alpha;
          ctx.fillStyle = hoverFillColor;
          ctx.fill(hex);
          ctx.restore();
        }
        if (hexPattern) {
          const { x, y } = gridOffset.current;
          ctx.save();
          ctx.translate(x, y);
          ctx.fillStyle = hexPattern;
          ctx.fillRect(-x, -y, width, height);
          ctx.restore();
        }
      } else if (isTri) {
        const halfW = resolvedSquareSize / 2;
        const colShift = Math.floor(gridOffset.current.x / halfW);
        const rowShift = Math.floor(gridOffset.current.y / resolvedSquareSize);
        const offsetX = ((gridOffset.current.x % halfW) + halfW) % halfW;
        const offsetY = ((gridOffset.current.y % resolvedSquareSize) + resolvedSquareSize) % resolvedSquareSize;
        const cols = Math.ceil(width / halfW) + 4;
        const rows = Math.ceil(height / resolvedSquareSize) + 4;

        for (let col = -2; col < cols; col += 1) {
          for (let row = -2; row < rows; row += 1) {
            const cx = col * halfW + offsetX;
            const cy = row * resolvedSquareSize + resolvedSquareSize / 2 + offsetY;
            const flip = ((col + colShift + row + rowShift) % 2 + 2) % 2 !== 0;
            const alpha = cellOpacities.current.get(`${col},${row}`);
            if (alpha) {
              ctx.globalAlpha = alpha;
              drawTriangle(cx, cy, resolvedSquareSize, flip);
              ctx.fillStyle = hoverFillColor;
              ctx.fill();
              ctx.globalAlpha = 1;
            }

            drawTriangle(cx, cy, resolvedSquareSize, flip);
            ctx.strokeStyle = borderColor;
            ctx.stroke();
          }
        }
      } else if (shape === 'circle') {
        const offsetX = ((gridOffset.current.x % resolvedSquareSize) + resolvedSquareSize) % resolvedSquareSize;
        const offsetY = ((gridOffset.current.y % resolvedSquareSize) + resolvedSquareSize) % resolvedSquareSize;
        const cols = Math.ceil(width / resolvedSquareSize) + 3;
        const rows = Math.ceil(height / resolvedSquareSize) + 3;

        for (let col = -2; col < cols; col += 1) {
          for (let row = -2; row < rows; row += 1) {
            const cx = col * resolvedSquareSize + resolvedSquareSize / 2 + offsetX;
            const cy = row * resolvedSquareSize + resolvedSquareSize / 2 + offsetY;
            const alpha = cellOpacities.current.get(`${col},${row}`);
            if (alpha) {
              ctx.globalAlpha = alpha;
              drawCircle(cx, cy, resolvedSquareSize);
              ctx.fillStyle = hoverFillColor;
              ctx.fill();
              ctx.globalAlpha = 1;
            }

            drawCircle(cx, cy, resolvedSquareSize);
            ctx.strokeStyle = borderColor;
            ctx.stroke();
          }
        }
      } else {
        const offsetX = ((gridOffset.current.x % resolvedSquareSize) + resolvedSquareSize) % resolvedSquareSize;
        const offsetY = ((gridOffset.current.y % resolvedSquareSize) + resolvedSquareSize) % resolvedSquareSize;
        const cols = Math.ceil(width / resolvedSquareSize) + 3;
        const rows = Math.ceil(height / resolvedSquareSize) + 3;

        for (let col = -2; col < cols; col += 1) {
          for (let row = -2; row < rows; row += 1) {
            const sx = col * resolvedSquareSize + offsetX;
            const sy = row * resolvedSquareSize + offsetY;
            const alpha = cellOpacities.current.get(`${col},${row}`);
            if (alpha) {
              ctx.globalAlpha = alpha;
              ctx.fillStyle = hoverFillColor;
              ctx.fillRect(sx, sy, resolvedSquareSize, resolvedSquareSize);
              ctx.globalAlpha = 1;
            }

            ctx.strokeStyle = borderColor;
            ctx.strokeRect(sx, sy, resolvedSquareSize, resolvedSquareSize);
          }
        }
      }
    };

    const updateAnimation = () => {
      const effectiveSpeed = reducedMotion ? 0 : Math.max(speed, 0.1);
      const wrapX = isHex ? hexHoriz * 2 : resolvedSquareSize;
      const wrapY = isHex ? hexVert : isTri ? resolvedSquareSize * 2 : resolvedSquareSize;

      switch (direction) {
        case 'right':
          gridOffset.current.x = (gridOffset.current.x - effectiveSpeed + wrapX) % wrapX;
          break;
        case 'left':
          gridOffset.current.x = (gridOffset.current.x + effectiveSpeed + wrapX) % wrapX;
          break;
        case 'up':
          gridOffset.current.y = (gridOffset.current.y + effectiveSpeed + wrapY) % wrapY;
          break;
        case 'down':
          gridOffset.current.y = (gridOffset.current.y - effectiveSpeed + wrapY) % wrapY;
          break;
        case 'diagonal':
          gridOffset.current.x = (gridOffset.current.x - effectiveSpeed + wrapX) % wrapX;
          gridOffset.current.y = (gridOffset.current.y - effectiveSpeed + wrapY) % wrapY;
          break;
        default:
          break;
      }

      updateCellOpacities();
      drawGrid();
      requestRef.current = requestAnimationFrame(updateAnimation);
    };

    const setHoveredCell = (nextCell: { x: number; y: number }) => {
      if (!hoveredSquare.current || hoveredSquare.current.x !== nextCell.x || hoveredSquare.current.y !== nextCell.y) {
        if (hoveredSquare.current && hoverTrailAmount > 0) {
          trailCells.current.unshift({ ...hoveredSquare.current });
          if (trailCells.current.length > hoverTrailAmount) trailCells.current.length = hoverTrailAmount;
        }
        hoveredSquare.current = nextCell;
      }
    };

    const handleMouseMove = (event: MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      const mouseX = event.clientX - rect.left;
      const mouseY = event.clientY - rect.top;

      if (isHex) {
        const colShift = Math.floor(gridOffset.current.x / hexHoriz);
        const offsetX = ((gridOffset.current.x % hexHoriz) + hexHoriz) % hexHoriz;
        const offsetY = ((gridOffset.current.y % hexVert) + hexVert) % hexVert;
        const adjustedX = mouseX - offsetX;
        const adjustedY = mouseY - offsetY;
        const col = Math.round(adjustedX / hexHoriz);
        const rowOffset = (col + colShift) % 2 !== 0 ? hexVert / 2 : 0;
        const row = Math.round((adjustedY - rowOffset) / hexVert);
        setHoveredCell({ x: col, y: row });
      } else if (isTri) {
        const halfW = resolvedSquareSize / 2;
        const offsetX = ((gridOffset.current.x % halfW) + halfW) % halfW;
        const offsetY = ((gridOffset.current.y % resolvedSquareSize) + resolvedSquareSize) % resolvedSquareSize;
        const adjustedX = mouseX - offsetX;
        const adjustedY = mouseY - offsetY;
        const col = Math.round(adjustedX / halfW);
        const row = Math.floor(adjustedY / resolvedSquareSize);
        setHoveredCell({ x: col, y: row });
      } else if (shape === 'circle') {
        const offsetX = ((gridOffset.current.x % resolvedSquareSize) + resolvedSquareSize) % resolvedSquareSize;
        const offsetY = ((gridOffset.current.y % resolvedSquareSize) + resolvedSquareSize) % resolvedSquareSize;
        const adjustedX = mouseX - offsetX;
        const adjustedY = mouseY - offsetY;
        const col = Math.round(adjustedX / resolvedSquareSize);
        const row = Math.round(adjustedY / resolvedSquareSize);
        setHoveredCell({ x: col, y: row });
      } else {
        const offsetX = ((gridOffset.current.x % resolvedSquareSize) + resolvedSquareSize) % resolvedSquareSize;
        const offsetY = ((gridOffset.current.y % resolvedSquareSize) + resolvedSquareSize) % resolvedSquareSize;
        const adjustedX = mouseX - offsetX;
        const adjustedY = mouseY - offsetY;
        const col = Math.floor(adjustedX / resolvedSquareSize);
        const row = Math.floor(adjustedY / resolvedSquareSize);
        setHoveredCell({ x: col, y: row });
      }
    };

    const handleMouseLeave = () => {
      if (hoveredSquare.current && hoverTrailAmount > 0) {
        trailCells.current.unshift({ ...hoveredSquare.current });
        if (trailCells.current.length > hoverTrailAmount) trailCells.current.length = hoverTrailAmount;
      }
      hoveredSquare.current = null;
    };

    resizeCanvas();
    const resizeObserver = new ResizeObserver(resizeCanvas);
    resizeObserver.observe(canvas);
    window.addEventListener('resize', resizeCanvas);
    canvas.addEventListener('mousemove', handleMouseMove);
    canvas.addEventListener('mouseleave', handleMouseLeave);
    const visibility = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && requestRef.current === null) {
        requestRef.current = requestAnimationFrame(updateAnimation);
      } else if (!entry.isIntersecting && requestRef.current !== null) {
        cancelAnimationFrame(requestRef.current);
        requestRef.current = null;
      }
    });
    visibility.observe(canvas);

    return () => {
      visibility.disconnect();
      window.removeEventListener('resize', resizeCanvas);
      resizeObserver.disconnect();
      canvas.removeEventListener('mousemove', handleMouseMove);
      canvas.removeEventListener('mouseleave', handleMouseLeave);
      if (requestRef.current !== null) cancelAnimationFrame(requestRef.current);
      requestRef.current = null;
    };
  }, [borderColor, direction, hoverFillColor, hoverTrailAmount, resolvedSquareSize, shape, speed]);

  return <canvas ref={canvasRef} className={`shapegrid-canvas ${className}`} aria-hidden="true" />;
}
