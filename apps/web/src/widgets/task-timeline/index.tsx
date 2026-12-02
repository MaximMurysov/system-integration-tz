import { Alert, Button, Space, Tag, Timeline, Typography } from 'antd';
import type { TimelineEntry } from '../../entities/task';

export interface TimelineFailure {
  key: string;
  message: string;
  retryLabel: string;
  onRetry: () => void;
}

export function TaskTimeline({
  entries,
  loading = false,
  failures = [],
  emptyText = 'Событий пока нет.',
}: {
  entries: TimelineEntry[];
  loading?: boolean;
  failures?: TimelineFailure[];
  emptyText?: string;
}) {
  return (
    <Space
      orientation="vertical"
      size="small"
      style={{ width: '100%', minWidth: 0 }}
    >
      <Typography.Title level={4} style={{ margin: 0 }}>
        Хронология событий
      </Typography.Title>
      {failures.map((failure) => (
        <Alert
          key={failure.key}
          type="error"
          title={failure.message}
          action={
            <Button onClick={failure.onRetry}>{failure.retryLabel}</Button>
          }
        />
      ))}
      {loading && entries.length === 0 && (
        <p role="status">Загрузка хронологии…</p>
      )}
      {!loading && entries.length === 0 && failures.length === 0 && (
        <Typography.Text type="secondary">{emptyText}</Typography.Text>
      )}
      {entries.length > 0 && (
        <Timeline
          items={entries.map((entry) => ({
            key: entry.key,
            color: entry.color,
            content: (
              <div style={{ overflowWrap: 'anywhere' }}>
                <Tag>{entry.sourceLabel}</Tag> <span>{entry.summary}</span>
              </div>
            ),
          }))}
        />
      )}
    </Space>
  );
}
