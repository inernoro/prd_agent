import { useContext, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, PenLine, Plus } from 'lucide-react';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { MobileCreateSheet } from '@/components/mobile/MobileCreateSheet';
import { MobileCreateSlot } from '@/components/mobile/createSlot';

type Choice = { key: string; label: string; icon?: ReactNode; group?: string };

export function ReportChoiceRows({ items, value, onChange }: {
  items: Choice[];
  value: string;
  onChange: (key: string) => void;
}) {
  return (
    <div className="px-5 pb-4">
      {items.map(({ key, label, icon, group }, index) => (
        <div key={key}>
          {group && group !== items[index - 1]?.group && (
            <div className="pt-3 text-xs text-token-muted">{group}</div>
          )}
          <button type="button" aria-pressed={key === value} onClick={() => onChange(key)}
            className={`flex min-h-12 w-full items-center gap-3 py-2 text-left text-[15px] active:opacity-60 ${key === value ? 'font-semibold text-token-primary' : 'text-token-secondary'}`}>
            {icon}<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{label}</span>
            {key === value && <Check size={17} aria-hidden />}
          </button>
        </div>
      ))}
    </div>
  );
}

export function ReportChoice({ title, items, value, onChange, children, className = '' }: {
  title: string;
  items: Choice[];
  value: string;
  onChange: (key: string) => void;
  children?: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" aria-label={title} aria-haspopup="dialog" aria-expanded={open}
        className={`flex min-h-11 min-w-11 items-center gap-1 text-sm active:opacity-60 ${className}`}
        onClick={() => setOpen(true)}>
        <span className="truncate">{children ?? items.find(item => item.key === value)?.label ?? title}</span>
        <ChevronDown size={14} className="shrink-0 text-token-muted" aria-hidden />
      </button>
      <MobileBottomSheet open={open} title={title} onClose={() => setOpen(false)}>
        <ReportChoiceRows items={items} value={value} onChange={(key) => { setOpen(false); onChange(key); }} />
      </MobileBottomSheet>
    </>
  );
}

/** 复用底栏的唯一加号。保留通用创建菜单，独立页没有底栏时就地展示。 */
export function ReportCreate({ label, context, onCreate, disabled }: {
  label: string;
  context: string;
  onCreate: () => void;
  disabled?: boolean;
}) {
  const slot = useContext(MobileCreateSlot);
  const [open, setOpen] = useState(false);
  if (!slot) return (
    <button type="button" className="min-h-11 min-w-11 shrink-0 text-sm disabled:opacity-50" disabled={disabled} onClick={onCreate}>{label}</button>
  );
  return (
    <>
      {createPortal(
        <button type="button" className="mobile-create-trigger" aria-label="报告快捷操作" aria-haspopup="dialog"
          aria-expanded={open} onClick={() => setOpen(true)}><span><Plus size={21} /></span></button>, slot)}
      <MobileCreateSheet open={open} onClose={() => setOpen(false)} title={context}
        items={[{ key: 'report', label, icon: <PenLine size={17} />, onClick: onCreate, disabled }]} />
    </>
  );
}
