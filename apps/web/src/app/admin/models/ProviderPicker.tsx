'use client';

import { useId, useState } from 'react';
import { Box, Button, Chip, IconButton, InputAdornment, ListItemButton, Popover, Stack, TextField, Typography } from '@mui/material';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import type { RoutingSlot } from './contracts';
import { configuredForSlot, matchingProviders, providerInfo, type ModelProvider } from './provider-options';

export function ProviderPicker({ label, value, providers, slot, disabled, onChange }: {
  label: string; value: string; providers: ModelProvider[]; slot: RoutingSlot; disabled: boolean;
  onChange: (provider: string) => void;
}) {
  const id = useId();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [search, setSearch] = useState('');
  const selected = providerInfo(value);
  const options = matchingProviders(providers, search);
  return <Box>
    <Typography variant="body2" sx={{ mb: 0.75 }}>服务商</Typography>
    <Button fullWidth variant="outlined" disabled={disabled} role="combobox" aria-label={`${label}服务商`}
      aria-expanded={Boolean(anchor)} aria-haspopup="dialog" aria-controls={anchor ? id : undefined}
      onClick={event => { setSearch(''); setAnchor(event.currentTarget); }}
      sx={{ justifyContent: 'flex-start', textAlign: 'left', py: 1.25, px: 1.5, gap: 1.5, borderColor: 'divider', color: 'text.primary', textTransform: 'none' }}>
      <Box component="img" src={`/providers/${selected.icon}`} alt="" sx={{
        width: 30, height: 30, flexShrink: 0,
        ...(selected.monochrome ? { '.dark &': { filter: 'invert(1)' } } : {}),
      }} />
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography component="span" variant="subtitle2" sx={{ display: 'block' }}>{selected.label}</Typography>
        <Typography component="span" variant="caption" color="text.secondary">{selected.subtitle}</Typography>
      </Box>
      <ChevronDown size={16} />
    </Button>
    <Popover id={id} open={Boolean(anchor)} anchorEl={anchor} onClose={() => setAnchor(null)}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
      slotProps={{ paper: { role: 'dialog', 'aria-label': `${label}选择模型服务商`, sx: { width: 560, maxWidth: 'calc(100vw - 32px)', mt: 1, p: 2 } } }}>
      <Stack direction="row" spacing={1} sx={{ mb: 2, alignItems: 'center' }}>
        <TextField autoFocus fullWidth size="small" type="search" placeholder="搜索服务商" value={search}
          onChange={event => setSearch(event.target.value)}
          slotProps={{ htmlInput: { 'aria-label': '搜索服务商' }, input: { startAdornment: <InputAdornment position="start"><Search size={16} /></InputAdornment> } }} />
        <IconButton aria-label="关闭服务商选择" onClick={() => setAnchor(null)} size="small"><X size={18} /></IconButton>
      </Stack>
      <Typography variant="overline" color="text.secondary">云端服务商</Typography>
      <Box role="listbox" aria-label={`${label}可选服务商`} sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1, mt: 0.75, maxHeight: '50dvh', overflowY: 'auto' }}>
        {options.map(provider => {
          const info = providerInfo(provider.id);
          const configured = configuredForSlot(provider, slot);
          return <ListItemButton key={provider.id} component="button" type="button" role="option" aria-selected={value === provider.id}
            selected={value === provider.id} onClick={() => { onChange(provider.id); setAnchor(null); }}
            sx={{ gap: 1, border: 1, borderColor: value === provider.id ? 'primary.main' : 'divider', borderRadius: 1.5, p: 1.25, minWidth: 0, textAlign: 'left' }}>
            <Box component="img" src={`/providers/${info.icon}`} alt="" sx={{
              width: 26, height: 26, flexShrink: 0,
              ...(info.monochrome ? { '.dark &': { filter: 'invert(1)' } } : {}),
            }} />
            <Box sx={{ minWidth: 0, flex: 1 }}>
              <Typography variant="subtitle2">{info.label}</Typography>
              <Typography variant="caption" color="text.secondary">{configured ? info.subtitle : '尚未配置凭据'}</Typography>
            </Box>
            {value === provider.id ? <Check size={16} aria-label="已选择" /> : configured ? <Chip size="small" label="已配置" variant="outlined" /> : null}
          </ListItemButton>;
        })}
      </Box>
      {!options.length && <Typography variant="body2" color="text.secondary" sx={{ py: 3, textAlign: 'center' }}>没有匹配的服务商，请换个关键词。</Typography>}
    </Popover>
  </Box>;
}
