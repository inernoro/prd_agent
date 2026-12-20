import { useCallback, useLayoutEffect, useRef, type ChangeEvent, type ClipboardEvent } from 'react';
import { Image as ImageIcon, X } from 'lucide-react';
import { toast } from '@/lib/toast';

export interface ScreenshotAttachment {
  id: string;
  dataUrl: string;
  name: string;
}

const MAX_SCREENSHOTS = 4;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = reader.onabort = () => reject(reader.error ?? new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function createAttachment(file: File, dataUrl: string): ScreenshotAttachment {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    dataUrl,
    name: file.name || 'pasted-screenshot.png',
  };
}

interface FrontEndScreenshotInputProps {
  notes: string;
  onNotesChange: (value: string) => void;
  screenshots: ScreenshotAttachment[];
  onScreenshotsChange: (next: ScreenshotAttachment[]) => void;
  placeholder: string;
}

export function FrontEndScreenshotInput({
  notes,
  onNotesChange,
  screenshots,
  onScreenshotsChange,
  placeholder,
}: FrontEndScreenshotInputProps) {
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  // 在读取之前按选择顺序占位。重置、删除或第二次粘贴后，旧读取只能更新自己的格子。
  const current = useRef(screenshots);
  const readQueue = useRef(Promise.resolve());
  useLayoutEffect(() => { current.current = screenshots; }, [screenshots]);
  const commit = useCallback((next: ScreenshotAttachment[]) => {
    current.current = next;
    onScreenshotsChange(next);
  }, [onScreenshotsChange]);

  const addImageFiles = useCallback((files: File[]) => {
    const images = files.filter(file => file.type.startsWith('image/'));
    if (!images.length) return toast.error('仅支持粘贴或上传图片');
    const batch = [];
    for (const file of images) {
      if (current.current.length + batch.length >= MAX_SCREENSHOTS) {
        toast.warning('最多添加 4 张截图，多出的图片未添加');
        break;
      }
      if (!file.size || file.size > MAX_IMAGE_BYTES) {
        toast.error(`${file.name || '图片'} 为空或超过 4 MB，请重新选择`);
        continue;
      }
      batch.push({ file, slot: createAttachment(file, '') });
    }
    if (!batch.length) return;
    commit([...current.current, ...batch.map(({ slot }) => slot)]);
    for (const { file, slot } of batch) {
      readQueue.current = readQueue.current.then(async () => {
        if (!current.current.includes(slot)) return;
        try {
          const dataUrl = await fileToDataUrl(file);
          if (!dataUrl) throw new Error();
          if (!current.current.includes(slot)) return;
          commit(current.current.map(item => item === slot ? { ...slot, dataUrl } : item));
        } catch {
          if (!current.current.includes(slot)) return;
          commit(current.current.filter(item => item !== slot));
          toast.error('读取图片失败，请换一张截图重试');
        }
      });
    }
    return readQueue.current;
  }, [commit]);

  const handlePaste = useCallback(async (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles: File[] = [];
    for (const item of e.clipboardData.items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) pastedFiles.push(file);
      }
    }
    if (pastedFiles.length === 0) return;
    e.preventDefault();
    await addImageFiles(pastedFiles);
  }, [addImageFiles]);

  const handleImageSelect = useCallback(async (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length > 0) await addImageFiles(files);
  }, [addImageFiles]);

  const removeScreenshot = useCallback((id: string) => {
    commit(current.current.filter(item => item.id !== id));
  }, [commit]);

  return (
    <label className="block">
      <span className="text-xs font-medium text-token-secondary">截图现象 / 设计稿差异描述</span>
      <p className="mt-1 text-[11px] text-token-muted">
        支持 Ctrl+V 直接粘贴截图，也可上传图片；可叠加文字说明差异点。
      </p>
      <textarea
        value={notes}
        onChange={(e) => onNotesChange(e.target.value)}
        onPaste={handlePaste}
        placeholder={placeholder}
        className="mt-2 w-full min-h-[100px] rounded-xl bg-token-nested px-3 py-2 text-sm text-token-primary placeholder:text-token-muted outline-none transition-colors duration-200"
      />

      {screenshots.length > 0 && (
        <div className="mt-3 grid grid-cols-2 gap-2">
          {screenshots.map((shot) => (
            <div
              key={shot.id}
              className="relative rounded-xl bg-token-nested overflow-hidden group"
            >
              {shot.dataUrl ? <img
                src={shot.dataUrl}
                alt={shot.name}
                className="w-full h-28 object-cover object-top"
              /> : <span role="status" className="skeleton-sheen grid h-28 place-items-center text-xs">正在读取截图</span>}
              <div className="absolute inset-x-0 bottom-0 px-2 py-1 bg-gradient-to-t from-black/80 to-transparent">
                <p className="text-[10px] text-token-secondary truncate">{shot.name}</p>
              </div>
              <button
                type="button"
                onClick={() => removeScreenshot(shot.id)}
                className="absolute top-1.5 right-1.5 h-6 w-6 rounded-md border border-token-subtle bg-black/55 text-white/70 opacity-0 group-hover:opacity-100 hover:bg-black/75 inline-flex items-center justify-center transition-opacity duration-200"
                aria-label="移除截图"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      <input
        ref={imageInputRef}
        type="file"
        className="hidden"
        accept="image/*"
        multiple
        onChange={handleImageSelect}
      />
      <button
        type="button"
        onClick={() => imageInputRef.current?.click()}
        className="mt-2 h-8 px-3 rounded-lg bg-token-nested hover-bg-soft text-xs text-token-secondary inline-flex items-center gap-1.5"
      >
        <ImageIcon className="w-3.5 h-3.5" />
        上传截图
      </button>
    </label>
  );
}
