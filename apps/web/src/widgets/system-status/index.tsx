import { useQuery } from '@tanstack/react-query';
import { Alert, Badge, Card, Flex, Spin, Typography } from 'antd';
import { systemHealthOptions } from '../../entities/system-health';
import { RefreshHealth } from '../../features/refresh-health';

const databaseStatus = {
  up: { badge: 'success', label: 'PostgreSQL подключён' },
  down: { badge: 'error', label: 'PostgreSQL недоступен' },
  unknown: { badge: 'default', label: 'Статус PostgreSQL неизвестен' },
} as const;

export function SystemStatus() {
  const health = useQuery(systemHealthOptions);
  const database =
    databaseStatus[health.isError ? 'unknown' : (health.data ?? 'unknown')];

  return (
    <Card
      title="Состояние системы"
      actions={[
        <RefreshHealth
          key="refresh"
          running={health.isFetching}
          refresh={() => void health.refetch()}
        />,
      ]}
    >
      {health.isPending ? (
        <Flex align="center" gap={12} role="status">
          <Spin size="small" />
          <Typography.Text>Проверяем подключение…</Typography.Text>
        </Flex>
      ) : (
        <Flex vertical gap={12}>
          {health.isError ? (
            <Alert type="error" title="API недоступен" showIcon />
          ) : (
            <Badge status="success" text="API доступен" />
          )}
          <Badge status={database.badge} text={database.label} />
        </Flex>
      )}
    </Card>
  );
}
