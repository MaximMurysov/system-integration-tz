import {
  Alert,
  Button,
  Card,
  Space,
  Statistic,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { AuthSession } from '@system-integration/contracts';
import {
  EmulatorControlError,
  emulatorControlErrorMessage,
  emulatorOperationStatusLabels,
  emulatorStateQuery,
} from '../../entities/emulator';
import { EmulatorScenarioForm } from '../../features/emulator-scenario';
import { EMULATOR_POLL_MS, usePolling } from '../../shared/polling';
import styles from './emulator-panel.module.css';

export function EmulatorPanel({ session }: { session: AuthSession }) {
  const { intervalFor } = usePolling();
  const stateQuery = useQuery(
    emulatorStateQuery(session, intervalFor(EMULATOR_POLL_MS)),
  );

  const error = stateQuery.error;
  const isDisabled =
    error instanceof EmulatorControlError &&
    error.code === 'EMULATOR_CONTROL_DISABLED';

  return (
    <section aria-label="Панель управления эмулятором">
      <Card
        title={
          <Typography.Title level={3} style={{ margin: 0 }}>
            Панель управления эмулятором (D08)
          </Typography.Title>
        }
        extra={
          <Button
            onClick={() => void stateQuery.refetch()}
            loading={stateQuery.isFetching}
          >
            Обновить эмулятор
          </Button>
        }
      >
        <Space
          orientation="vertical"
          size="middle"
          style={{ width: '100%', minWidth: 0 }}
        >
          {stateQuery.isPending && (
            <p role="status">Загрузка состояния эмулятора…</p>
          )}

          {stateQuery.isError && (
            <Alert
              type={isDisabled ? 'info' : 'error'}
              showIcon
              title={
                error instanceof EmulatorControlError
                  ? emulatorControlErrorMessage(error.status, error.code)
                  : 'Не удалось получить состояние эмулятора.'
              }
              action={
                !isDisabled ? (
                  <Button onClick={() => void stateQuery.refetch()}>
                    Повторить чтение
                  </Button>
                ) : undefined
              }
            />
          )}

          {stateQuery.data && (
            <>
              <div className={styles.metrics}>
                <div className={styles.metricCard}>
                  <Statistic
                    title="Операции (emulator-db)"
                    value={stateQuery.data.totals.operations}
                  />
                </div>
                <div className={styles.metricCard}>
                  <Statistic
                    title="Исполнения (emulator-db)"
                    value={stateQuery.data.totals.executions}
                  />
                </div>
                <div className={styles.metricCard}>
                  <Statistic
                    title="События (emulator-db)"
                    value={stateQuery.data.totals.events}
                  />
                </div>
              </div>

              <div>
                <Typography.Text strong>Активный сценарий: </Typography.Text>
                {stateQuery.data.activeScenario ? (
                  <Tag color="volcano">
                    {stateQuery.data.activeScenario.mode} · осталось:{' '}
                    {stateQuery.data.activeScenario.remaining} · задержка:{' '}
                    {stateQuery.data.activeScenario.delayMs} мс
                  </Tag>
                ) : (
                  <Tag color="green">NORMAL (штатный режим)</Tag>
                )}
              </div>

              <EmulatorScenarioForm session={session} />

              <Tabs
                items={[
                  {
                    key: 'operations',
                    label: `Операции (${stateQuery.data.recentOperations.length})`,
                    children: stateQuery.data.recentOperations.length ? (
                      <ul className={styles.list}>
                        {stateQuery.data.recentOperations.map((op) => (
                          <li key={op.operationId} className={styles.listItem}>
                            <Typography.Text strong>{op.title}</Typography.Text>{' '}
                            <Tag>
                              {emulatorOperationStatusLabels[op.status]}
                            </Tag>{' '}
                            <Tag color="geekblue">{op.scenario}</Tag>{' '}
                            <span>
                              Исполнений: {op.executionCount} · ID:{' '}
                              {op.operationId}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <Typography.Text type="secondary">
                        Операций в эмуляторе пока нет.
                      </Typography.Text>
                    ),
                  },
                  {
                    key: 'events',
                    label: `События (${stateQuery.data.recentEvents.length})`,
                    children: stateQuery.data.recentEvents.length ? (
                      <ul className={styles.list}>
                        {stateQuery.data.recentEvents.map((event) => (
                          <li key={event.eventId} className={styles.listItem}>
                            <Tag>v{event.version}</Tag>{' '}
                            <Tag>
                              {emulatorOperationStatusLabels[event.status]}
                            </Tag>{' '}
                            <span>
                              Операция: {event.operationId} · Доставок:{' '}
                              {event.deliveries.length}
                              {event.deliveries.length > 0 && (
                                <>
                                  {' '}
                                  (
                                  {event.deliveries
                                    .map(
                                      (d) =>
                                        `${d.status}, попыток: ${d.attempts}`,
                                    )
                                    .join('; ')}
                                  )
                                </>
                              )}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <Typography.Text type="secondary">
                        Событий эмулятора пока нет.
                      </Typography.Text>
                    ),
                  },
                  {
                    key: 'scenarios',
                    label: `История сценариев (${stateQuery.data.recentScenarios.length})`,
                    children: stateQuery.data.recentScenarios.length ? (
                      <ul className={styles.list}>
                        {stateQuery.data.recentScenarios.map((scenario) => (
                          <li key={scenario.id} className={styles.listItem}>
                            <Tag
                              color={
                                scenario.remaining > 0 ? 'volcano' : 'default'
                              }
                            >
                              {scenario.mode}
                            </Tag>{' '}
                            <span>
                              Осталось: {scenario.remaining} · Задержка:{' '}
                              {scenario.delayMs} мс ·{' '}
                              {new Date(scenario.createdAt).toLocaleString()}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <Typography.Text type="secondary">
                        Сценарии ещё не задавались.
                      </Typography.Text>
                    ),
                  },
                ]}
              />
            </>
          )}
        </Space>
      </Card>
    </section>
  );
}
