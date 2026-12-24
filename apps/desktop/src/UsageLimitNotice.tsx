import type { UsageLimit } from '@cc-desk-tunnel/protocol';
import { useT } from './i18n.ts';
import { timeAhead } from './messageTime.ts';

// Shown above the message box while the plan quota is used up: when the session goes on by itself, which can be
// cancelled here, or, for one open in a terminal, when the quota resets.
export default function UsageLimitNotice({
  limit,
  disabled,
  cancel,
}: {
  limit: UsageLimit;
  disabled: boolean;
  cancel: () => void;
}) {
  const t = useT();
  const at = timeAhead(t, limit.resetsAt);
  return (
    <div className="queue-hold" role="status">
      <span>{t(limit.continues ? 'session:limit.continues' : 'session:limit.resets', { at })}</span>
      {limit.continues && (
        <button type="button" className="link-button" disabled={disabled} onClick={cancel}>
          {t('common:cancel')}
        </button>
      )}
    </div>
  );
}
