import { useEffect, useState } from 'react';
import { Clock, FolderLock } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { modeBadge } from '@/lib/files/actions';
import { timeLeftLabel } from '@/lib/files/rail';

/** Re-render every 30 s so "time left" stays honest. */
function useNow(intervalMs = 30000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/**
 * Header badges for the open session: the file-transfer mode, "Files only"
 * when the access request is FILES_ONLY, and the time left on the access.
 */
function AccessBadge({ mode, accessType, endsAt }) {
  const now = useNow();
  const badge = modeBadge(mode);
  const left = timeLeftLabel(endsAt, now);
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5" aria-label="Access">
      <Badge tone={badge.tone} dot>
        {badge.label}
      </Badge>
      {accessType === 'FILES_ONLY' && (
        <Badge tone="info" icon={FolderLock} title="This access gives SFTP only: no shell, no port forwarding">
          Files only
        </Badge>
      )}
      {left && (
        <Badge tone={left === 'expired' ? 'danger' : 'neutral'} icon={Clock} title={endsAt ? new Date(endsAt).toLocaleString() : undefined}>
          {left === 'expired' ? 'Expired' : left}
        </Badge>
      )}
    </div>
  );
}

export default AccessBadge;
