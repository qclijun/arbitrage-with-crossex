import { useTranslation } from 'react-i18next';
import type { MarketFeedStatus } from '../../../../src/core/funding/market';
import { Chip } from '../../components/Chip';
import { fmtTime, toDate } from '../../lib/fmt';

function keyword(feed: MarketFeedStatus) {
  const failure = feed.lastFailure;
  const category = feed.error ?? failure?.category;
  if (failure?.code === 'ECONNABORTED' || failure?.code === 'ETIMEDOUT') return 'funding.timeout' as const;
  if (failure?.code === 'ENOTFOUND' || failure?.code === 'EAI_AGAIN') return 'funding.dns' as const;
  if (category === 'rate-limited' || failure?.httpStatus === 429) return 'funding.rateLimit' as const;
  if (category === 'auth') return 'funding.accessDenied' as const;
  if (category === 'no-feed') return 'funding.noFeed' as const;
  if (category === 'empty' || failure?.code === 'INVALID_RESPONSE') return 'funding.invalidData' as const;
  if (failure?.httpStatus && failure.httpStatus >= 500) return 'funding.upstream' as const;
  if (category === 'network') return 'funding.network' as const;
  if (failure?.httpStatus) return 'funding.httpStatus' as const;
  return 'funding.failed' as const;
}

export function FundingFeedNotices({ feeds }: { feeds: MarketFeedStatus[] }) {
  const { t } = useTranslation();
  return <>{feeds.filter((f) => !f.ok || f.lastFailure).map((f) => {
    const failure = f.lastFailure;
    const label = t(f.ok ? 'funding.recoveredLabel' : 'funding.failedLabel', {
      venue: f.venue, keyword: t(keyword(f), { status: failure?.httpStatus }),
    });
    const title = [
      label,
      t('funding.reason', { reason: failure?.reason ?? f.error ?? t('funding.unknownReason') }),
      ...(failure?.endpoint ? [t('funding.endpoint', { endpoint: failure.endpoint })] : []),
      ...(failure?.code ? [t('funding.code', { code: failure.code })] : []),
      t('funding.failedAt', { time: failure ? fmtTime(toDate(failure.at)) : t('common.unknown') }),
      t('funding.successAt', { time: f.at !== null ? fmtTime(toDate(f.at)) : t('common.unknown') }),
    ].join('\n');
    return <span key={f.venue} tabIndex={0} title={title} className="inline-flex cursor-help rounded-sm focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink-400">
      <Chip sm tone={f.ok ? 'neutral' : 'amber'}>{label}</Chip>
    </span>;
  })}</>;
}
