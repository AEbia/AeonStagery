import { useState, type CSSProperties, type ReactNode } from 'react';
import { InfoTip } from '../Tooltip';

export function SettingsSection({ title, children, last = false, ariaLabel }: {
  title?: string; children: ReactNode; last?: boolean; ariaLabel?: string;
}) {
  return <section aria-label={ariaLabel} className={`settings-dialog__section${last ? ' settings-dialog__section--last' : ''}`}>
    {title && <div className="settings-dialog__section-title">{title}</div>}
    <div className="settings-dialog__section-body">{children}</div>
  </section>;
}

export function SettingsItem({ title, description, control }: { title: string; description?: string; control: ReactNode }) {
  return <div className="settings-dialog__setting">
    <div className="settings-dialog__setting-copy">
      <div className="settings-dialog__setting-title">
        <span>{title}</span>
        {description && <InfoTip content={description} title={title} ariaLabel={`${title}说明`} />}
      </div>
    </div>
    <div className="settings-dialog__setting-control">{control}</div>
  </div>;
}

export function SettingsSegmentedControl<T extends string | number | boolean>({ options, value, onChange, ariaLabel }: {
  options: { label: string; value: T }[]; value: T; onChange: (value: T) => void; ariaLabel?: string;
}) {
  return <div role="group" aria-label={ariaLabel} className="settings-dialog__segmented">
    {options.map(option => <button key={option.label} type="button" onClick={() => onChange(option.value)}
      aria-pressed={value === option.value} className={`btn settings-dialog__segmented-option${value === option.value ? ' is-active' : ''}`}>
      {option.label}
    </button>)}
  </div>;
}

interface SettingsTextInputProps {
  ariaLabel: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  style?: CSSProperties;
  inputStyle?: CSSProperties;
  disabled?: boolean;
  readOnly?: boolean;
  list?: string;
}

export function SettingsTextInput({ ariaLabel, value, onChange, placeholder, style, inputStyle, disabled, readOnly, list }: SettingsTextInputProps) {
  const [isFocused, setIsFocused] = useState(false);
  return <div className="settings-dialog__input-wrap" style={style}>
    <input type="text" name={ariaLabel} autoComplete="off" aria-label={ariaLabel} value={value}
      onChange={event => onChange(event.target.value)} placeholder={placeholder}
      onFocus={() => setIsFocused(true)} onBlur={() => setIsFocused(false)} disabled={disabled} readOnly={readOnly} list={list}
      className={`settings-dialog__input${isFocused ? ' is-focused' : ''}`} style={inputStyle} />
  </div>;
}
