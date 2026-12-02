import { Layout, Typography } from 'antd';
import { AuthPanel } from '../../widgets/auth-panel';
import { OperatorIncidents } from '../../widgets/operator-incidents';
import { SystemStatus } from '../../widgets/system-status';
import { Tasks } from '../../widgets/tasks';
import styles from './home.module.css';

export function HomePage() {
  return (
    <Layout>
      <Layout.Content className={styles.layout}>
        <div className={styles.content}>
          <Typography.Title level={1}>System Integration</Typography.Title>
          <AuthPanel
            renderPrivate={(session) => {
              const sessionKey =
                session.user.id +
                ':' +
                session.user.role +
                ':' +
                session.csrfToken;
              return (
                <>
                  {session.user.role === 'OPERATOR' && (
                    <OperatorIncidents
                      key={'incidents:' + sessionKey}
                      session={session}
                    />
                  )}
                  <Tasks key={sessionKey} session={session} />
                </>
              );
            }}
          />
          <SystemStatus />
        </div>
      </Layout.Content>
    </Layout>
  );
}
