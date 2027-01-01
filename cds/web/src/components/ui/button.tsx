import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary-hover',
        destructive: 'bg-destructive text-destructive-foreground hover:bg-destructive-hover',
        outline: 'border border-input bg-background hover:bg-accent hover:text-accent-foreground',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80',
        /* 次要动作：浅底无描边（规范 R-06）；列表里每行一个的主动作用 tint，整屏只留一个实心橙（R-07、M-09） */
        soft: 'cds-bl-fill',
        tint: 'bg-primary/10 text-primary hover:bg-primary/[0.16]',
        ghost: 'hover:bg-accent hover:text-accent-foreground',
        link: 'text-primary underline-offset-4 hover:underline',
      },
      size: {
        // Icon-to-button ratio ≥ 55% — default 36×36 holds a 20×20 icon. See
        // cds/CLAUDE.md §1 (the rule the old web/ kept violating).
        default: 'h-9 px-4 py-2 [&_svg]:size-5',
        sm: 'h-8 rounded-md px-3 text-xs [&_svg]:size-4',
        lg: 'h-10 rounded-md px-8 [&_svg]:size-5',
        icon: 'h-9 w-9 [&_svg]:size-5',
      },
    },
    compoundVariants: [
      {
        variant: ['default', 'destructive'],
        className: 'disabled:bg-secondary disabled:text-muted-foreground disabled:opacity-100',
      },
    ],
    defaultVariants: { variant: 'default', size: 'default' },
  }
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

// A dense workspace can choose its default without resizing buttons elsewhere.
const ButtonSizeContext = React.createContext<NonNullable<ButtonProps['size']>>('default');
export const ButtonSizeProvider = ButtonSizeContext.Provider;

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const defaultSize = React.useContext(ButtonSizeContext);
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp className={cn(buttonVariants({ variant, size: size ?? defaultSize, className }))} ref={ref} {...props} />
    );
  }
);
Button.displayName = 'Button';

export { buttonVariants };
