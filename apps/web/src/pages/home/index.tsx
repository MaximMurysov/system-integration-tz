import { Layout, Typography } from 'antd';
import { AuthPanel } from '../../widgets/auth-panel';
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
            renderPrivate={(session) => (
              <Tasks
                key={
                  session.user.id +
                  ':' +
                  session.user.role +
                  ':' +
                  session.csrfToken
                }
                session={session}
              />
            )}
          />
          <SystemStatus />
        </div>
      </Layout.Content>
    </Layout>
  );
}
