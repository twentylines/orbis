import { IconEye, IconEyeClosed } from '@tabler/icons-react';
import { useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { InputGroup } from '../Input';
import './password-input.css';

export const PasswordInput = (props: ComponentProps<typeof InputGroup>) => {
  const [passwordVisible, setPasswordVisible] = useState(false);
  const { t } = useTranslation();
  const Eye = passwordVisible ? IconEyeClosed : IconEye;

  return (
    <InputGroup
      {...props}
      type={passwordVisible ? 'text' : 'password'}
      groupClassName="orbis-password-field"
      data-focus-surface="parent"
      groupSuffix={
        <button
          part="button"
          data-wordless=""
          type="button"
          disabled={props.disabled}
          onClick={() => setPasswordVisible((visible) => !visible)}
          aria-label={passwordVisible ? t('APP_INSTALL_FORM_HIDE_PASSWORD') : t('APP_INSTALL_FORM_SHOW_PASSWORD')}
        >
          <Eye part="button.icon" size={20} aria-hidden="true" />
        </button>
      }
    />
  );
};
