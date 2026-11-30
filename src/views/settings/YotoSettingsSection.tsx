import React from 'react';
import { LogOut, Radio } from 'lucide-react';
import type { YotoAuthState } from '../../yoto/yotoAuth';

interface YotoSettingsSectionProps {
  yotoAuthState: YotoAuthState;
  onConnectYoto: () => void;
  onSignOutYoto: () => void;
}

export const YotoSettingsSection: React.FC<YotoSettingsSectionProps> = ({
  yotoAuthState,
  onConnectYoto,
  onSignOutYoto,
}) => {
  const isConnected = yotoAuthState.status === 'connected';
  const isExpired = yotoAuthState.status === 'expired';

  return (
    <section
      className="settings-section"
      aria-label="Yoto Make Your Own"
      data-testid="yoto-settings-section"
    >
      <div className="settings-section__head">
        <div>
          <h3 className="settings-section__title">Yoto Make Your Own</h3>
          <p className="settings-section__sub">
            Upload recorded chapters and book cover art directly to your Yoto
            MYO playlists—no extra server needed.
          </p>
        </div>
      </div>

      <div className="drive-account-card">
        <div className="drive-account-card__row">
          <div className="drive-account-card__status">
            <Radio size={18} />
            <div>
              <div className="drive-account-card__label">
                {isConnected
                  ? 'Connected to Yoto'
                  : isExpired
                    ? 'Yoto session expired'
                    : 'Not connected'}
              </div>
              <div className="drive-account-card__sub">
                {isConnected
                  ? 'Ready to send or update MYO playlists from any book.'
                  : isExpired
                    ? 'Reconnect to continue uploading MYO playlists.'
                    : 'Sign in once with your Yoto account to enable 1-tap uploads.'}
              </div>
            </div>
          </div>

          {isConnected ? (
            <button
              type="button"
              id="yoto-settings-disconnect-btn"
              className="btn btn-ghost btn-sm"
              onClick={onSignOutYoto}
            >
              <LogOut size={14} />
              Disconnect
            </button>
          ) : (
            <button
              type="button"
              id="yoto-settings-connect-btn"
              className="btn btn-primary btn-sm"
              onClick={onConnectYoto}
            >
              <Radio size={14} />
              {isExpired ? 'Reconnect' : 'Connect'}
            </button>
          )}
        </div>
      </div>
    </section>
  );
};
