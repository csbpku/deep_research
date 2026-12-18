'use client';

import { forwardRef, type ButtonHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import Box from '@mui/material/Box';
import { type SxProps, type Theme } from '@mui/material/styles';

import { AppButton as MaterialButton } from '@/components/material/AppButton';

export type EditorButtonVariant = 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost' | 'link';
export type EditorButtonSize = 'default' | 'sm' | 'xs' | 'lg' | 'icon' | 'icon-sm';

export interface EditorButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: EditorButtonVariant;
  size?: EditorButtonSize;
  sx?: SxProps<Theme>;
}

/** Preserve the editor's button call sites while rendering with the shared MUI theme. */
export const Button = forwardRef<HTMLButtonElement, EditorButtonProps>(function Button(
  { variant = 'default', size = 'default', className, sx, ...props },
  ref,
) {
  const muiVariant = variant === 'outline' ? 'outlined' : variant === 'ghost' || variant === 'link' ? 'text' : 'contained';
  const color = variant === 'destructive' ? 'error' : variant === 'ghost' || variant === 'outline' || variant === 'secondary' ? 'inherit' : 'primary';
  const sizeSx: SxProps<Theme> = {
    ...(size === 'xs' ? { '@media (pointer: fine)': { minHeight: 28, px: 1, py: 0.5 } } : {}),
    ...(size === 'sm' ? { '@media (pointer: fine)': { minHeight: 32, px: 1.5, py: 0.5 } } : {}),
    ...(size === 'lg' ? { minHeight: 'var(--dr-touch-target)', px: 3 } : {}),
    ...(size === 'icon' || size === 'icon-sm'
      ? {
          width: 'var(--dr-control-height)',
          minWidth: 'var(--dr-control-height)',
          px: 0,
          gap: 0,
        }
      : {}),
    ...(size === 'icon' ? { minHeight: 'var(--dr-control-height)' } : {}),
    ...(variant === 'secondary'
      ? {
          bgcolor: 'action.selected',
          color: 'text.primary',
          '&:hover': { bgcolor: 'action.focus' },
        }
      : {}),
    ...(variant === 'link' ? { minHeight: 'auto', px: 0, textDecoration: 'underline', textUnderlineOffset: 3 } : {}),
  };

  return (
    <MaterialButton
      ref={ref}
      {...props}
      className={className}
      variant={muiVariant}
      color={color}
      size={size === 'default' || size === 'lg' ? 'medium' : 'small'}
      sx={sx ? [sizeSx, ...(Array.isArray(sx) ? sx : [sx])] : sizeSx}
    />
  );
});

const editorTextareaSx: SxProps<Theme> = {
  display: 'block',
  boxSizing: 'border-box',
  width: '100%',
  maxWidth: '100%',
  px: 1.5,
  py: 1.25,
  border: '1px solid',
  borderColor: 'text.disabled',
  borderRadius: 'var(--dr-radius-small)',
  bgcolor: 'background.paper',
  color: 'text.primary',
  fontFamily: 'inherit',
  fontSize: 'var(--dr-type-body)',
  lineHeight: 'var(--dr-line-height-body)',
  resize: 'vertical',
  '&::placeholder': { color: 'text.disabled', opacity: 1 },
  '&:hover': { borderColor: 'text.secondary' },
  '&:focus-visible': { outline: '2px solid var(--dr-color-primary)', outlineOffset: 2, borderColor: 'primary.main' },
  '&:read-only': { bgcolor: 'action.hover' },
};

export interface EditorTextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  sx?: SxProps<Theme>;
}

/** A MUI-system styled native textarea; keeping the actual textarea preserves selection APIs and undo. */
export const Textarea = forwardRef<HTMLTextAreaElement, EditorTextareaProps>(function Textarea({ sx, ...props }, ref) {
  return (
    <Box
      component="textarea"
      ref={ref}
      {...props}
      sx={sx ? [editorTextareaSx, ...(Array.isArray(sx) ? sx : [sx])] : editorTextareaSx}
    />
  );
});
