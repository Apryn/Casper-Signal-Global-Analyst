import React, { useState, useEffect } from 'react';

const CUSTOM_SENTINEL = '__CUSTOM__';

/**
 * Reusable dropdown with a "+ Lainnya (Ketik Manual)" option.
 * Supports options as string[] or { value: string, label: string }[].
 */
const CustomSelect = ({
  value = '',
  onChange,
  options = [],
  customOptionLabel = '+ Lainnya (Ketik Manual)...',
  customPlaceholder = 'Ketik manual...',
  className = '',
  inputClassName = '',
  required = false,
  disabled = false,
}) => {
  const normalizedOptions = options.map((opt) =>
    typeof opt === 'string' ? { value: opt, label: opt } : opt
  );

  const isPresetValue = (val) =>
    normalizedOptions.some((o) => o.value === val);

  const [isCustomMode, setIsCustomMode] = useState(
    Boolean(value) && !isPresetValue(value)
  );

  useEffect(() => {
    if (value && !isPresetValue(value)) {
      setIsCustomMode(true);
    } else if (value && isPresetValue(value)) {
      setIsCustomMode(false);
    }
  }, [value, options.length]);

  const handleSelectChange = (e) => {
    const selected = e.target.value;
    if (selected === CUSTOM_SENTINEL) {
      setIsCustomMode(true);
      if (isPresetValue(value)) {
        onChange('');
      }
    } else {
      setIsCustomMode(false);
      onChange(selected);
    }
  };

  return (
    <div className="space-y-1.5">
      <select
        value={isCustomMode ? CUSTOM_SENTINEL : value}
        onChange={handleSelectChange}
        className={className}
        required={required && !isCustomMode}
        disabled={disabled}
      >
        {normalizedOptions.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
        <option value={CUSTOM_SENTINEL}>{customOptionLabel}</option>
      </select>

      {isCustomMode && (
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={customPlaceholder}
          required={required}
          disabled={disabled}
          autoFocus
          className={inputClassName || className}
        />
      )}
    </div>
  );
};

export default CustomSelect;
