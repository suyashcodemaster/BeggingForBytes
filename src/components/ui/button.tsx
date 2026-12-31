import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from 'cn';
import { Slot } from '@radix-ui/react-slot';

const buttonVariants = cva(
  'inline-flex min-h-11 items-center justify-center gap-2 rounded-[2px] border px-3.5 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed',
  {
    variants: {
      variant: {
        default:
          'border-primary bg-primary text-primary-foreground hover:border-accent-hover hover:bg-accent-hover',
        outline: 'border-border bg-card text-foreground hover:border-foreground',
        secondary: 'border-foreground bg-foreground text-card hover:bg-foreground/85',
        destructive: 'border-destructive/40 text-destructive hover:border-destructive hover:bg-danger-bg',
        ghost: 'border-transparent hover:border-foreground',
      },
      size: {
        default: '',
        lg: 'min-h-12 px-6',
        icon: 'size-11 p-0 text-xl',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  }
);

function Button({
  className,
  variant = 'default',
  size = 'default',
  asChild = false,
  ...props
}: React.ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  }) {
  const Comp = asChild ? Slot : 'button';

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
