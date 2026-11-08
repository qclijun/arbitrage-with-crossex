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

function FeedNotice({ feed, recovered = false }: { feed: MarketFeedStatus; recovered?: boolean }) {
  const { t } = useTranslation();
  const failure = feed.lastFailure;
  const label = t(recovered ? 'funding.recoveredLabel' : 'funding.failedLabel', {
    venue: feed.venue, keyword: t(keyword(feed), { status: failure?.httpStatus }),
  });
  const title = [
    label,
    t('funding.reason', { reason: failure?.reason ?? feed.error ?? t('funding.unknownReason') }),
    ...(failure?.endpoint ? [t('funding.endpoint', { endpoint: failure.endpoint })] : []),
    ...(failure?.code ? [t('funding.code', { code: failure.code })] : []),
    t('funding.failedAt', { time: failure ? fmtTime(toDate(failure.at)) : t('common.unknown') }),
    t('funding.successAt', { time: feed.at !== null ? fmtTime(toDate(feed.at)) : t('common.unknown') }),
  ].join('\n');
  return <span tabIndex={0} title={title} className="inline-flex cursor-help rounded-sm focus-visible:outline focus-visible:outline-1 focus-visible:outline-ink-400">
    <Chip sm tone={recovered ? 'neutral' : 'amber'}>{label}</Chip>
  </span>;
}

export function FundingFeedNotices({ feeds }: { feeds: MarketFeedStatus[] }) {
  const active = feeds.filter((feed) => !feed.ok);
  const recovered = feeds.filter((feed) => feed.ok && feed.lastFailure);
  const { t } = useTranslation();
  return <>
    {active.map((feed) => <FeedNotice key={feed.venue} feed={feed} />)}
    {recovered.length > 0 && (
      <details className="text-[11px] text-ink-400">
        <summary className="cursor-pointer select-none hover:text-ink-200">
          {t('funding.recoveredSummary', { count: recovered.length })}
        </summary>
        <div className="mt-1 flex flex-wrap gap-2">
          {recovered.map((feed) => <FeedNotice key={feed.venue} feed={feed} recovered />)}
        </div>
      </details>
    )}
  </>;
}
