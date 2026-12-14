import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Gauge } from 'lucide-react';

import type { ProviderModelOption } from '../../../../types/app';
import { DEFAULT_EFFORT_VALUE } from '../../constants/providerEffort';
import { useComposerMenuAnchor } from '../../hooks/useComposerMenuAnchor';

import {
  ComposerMenuHeading,
  ComposerMenuItem,
  ComposerMenuSurface,
} from './ComposerMenuPrimitives';

type EffortOption = NonNullable<ProviderModelOption['effort']>['values'][number];

interface ComposerModelMenuProps {
  effort: string;
  effortOptions: EffortOption[];
  onSelectEffort: (effort: string) => void;
  model: string;
  modelOptions: ProviderModelOption[];
  onSelectModel: (model: string) => void;
  modelsLoading: boolean;
}

function ChoiceMenu({
  ariaLabel, heading, label, options, selected, onSelect, loadingLabel, isEffort = false,
}: {
  ariaLabel: string;
  heading: string;
  label: string;
  options: ProviderModelOption[];
  selected: string;
  onSelect: (value: string) => void;
  loadingLabel?: string;
  isEffort?: boolean;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const close = useCallback(() => setIsOpen(false), []);
  const { triggerRef, menuRef, anchor, updateAnchor } = useComposerMenuAnchor(isOpen, close);

  useEffect(() => {
    if (!isOpen) return;
    const menu = menuRef.current;
    const choice = menu?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
      ?? menu?.querySelector('button');
    choice?.focus({ preventScroll: true });
    choice?.scrollIntoView({ block: 'nearest' });
  }, [isOpen, menuRef]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          updateAnchor();
          setIsOpen((current) => !current);
        }}
        className={`flex h-8 items-center gap-1 rounded-lg border border-border/60 bg-muted/40 px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted ${isEffort ? 'shrink-0' : 'min-w-0 max-w-20 sm:max-w-56'}`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-label={`${ariaLabel} · ${label}`}
        title={`${ariaLabel} · ${label}`}
      >
        {isEffort && <Gauge aria-hidden className="hidden h-3.5 w-3.5 text-muted-foreground sm:block" />}
        <span className="truncate">{label}</span>
      </button>

      {isOpen && anchor && createPortal(
        <ComposerMenuSurface anchor={anchor} menuRef={menuRef} ariaLabel={ariaLabel}>
          <ComposerMenuHeading>{heading}</ComposerMenuHeading>
          {options.length === 0 && loadingLabel && (
            <p className="px-2.5 py-1.5 text-sm text-muted-foreground">{loadingLabel}</p>
          )}
          {options.map((option, index) => (
            <div key={option.value}>
              {option.provider && options[index - 1]?.provider !== option.provider && (
                <ComposerMenuHeading>
                  {option.provider === 'devin' ? 'Devin' : 'Claude'}
                </ComposerMenuHeading>
              )}
              <ComposerMenuItem
                label={option.label || option.value}
                description={isEffort ? option.description : undefined}
                isSelected={option.value === selected}
                onSelect={() => {
                  onSelect(option.value);
                  close();
                  triggerRef.current?.focus();
                }}
              />
            </div>
          ))}
        </ComposerMenuSurface>,
        document.body,
      )}
    </>
  );
}

export default function ComposerModelMenu({
  effort, effortOptions, onSelectEffort, model, modelOptions, onSelectModel, modelsLoading,
}: ComposerModelMenuProps) {
  const { t } = useTranslation('chat');
  const modelLabel = modelOptions.find((option) => option.value === model)?.label || model;
  const reasoning = t('composer.reasoning', { defaultValue: 'Reasoning effort' });
  const formatEffort = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

  return (
    <>
      {(modelOptions.length > 0 || modelsLoading) && (
        <ChoiceMenu
          ariaLabel={t('composer.modelMenu', { defaultValue: 'Select model' })}
          heading={t('composer.model', { defaultValue: 'Model' })}
          label={modelLabel}
          options={modelOptions}
          selected={model}
          onSelect={onSelectModel}
          loadingLabel={t('composer.loadingModels', { defaultValue: 'Loading models…' })}
        />
      )}
      {effortOptions.length > 0 && (
        <ChoiceMenu
          key={model}
          isEffort
          ariaLabel={reasoning}
          heading={reasoning}
          label={effort === DEFAULT_EFFORT_VALUE
            ? t('composer.effortAuto', { defaultValue: 'Auto' })
            : formatEffort(effort)}
          options={[
            { value: DEFAULT_EFFORT_VALUE, label: t('composer.effortDefault', { defaultValue: 'Default' }) },
            ...effortOptions.map(({ value, description }) => ({
              value,
              label: formatEffort(value),
              description: description && t(`composer.effortHints.${value}`, { defaultValue: description }),
            })),
          ]}
          selected={effort}
          onSelect={onSelectEffort}
        />
      )}
    </>
  );
}
