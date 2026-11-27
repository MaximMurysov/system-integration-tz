import { Layout, Typography } from 'antd';
import { SystemStatus } from '../../widgets/system-status';
import styles from './home.module.css';

export function HomePage() {
  return (
    <Layout>
      <Layout.Content className={styles.layout}>
        <div className={styles.content}>
          <Typography.Title level={1}>System Integration</Typography.Title>
          <SystemStatus />
        </div>
      </Layout.Content>
    </Layout>
  );
}
