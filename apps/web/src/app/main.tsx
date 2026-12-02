import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App, ConfigProvider } from 'antd';
import 'antd/dist/reset.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { HomePage } from '../pages/home';

const root = document.getElementById('root');
if (!root) throw new Error('Application root is missing');

const queryClient = new QueryClient();

createRoot(root).render(
  <StrictMode>
    <ConfigProvider
      theme={{
        token: {
          colorPrimary: '#245ac1',
          borderRadius: 10,
          colorBgLayout: '#f2f5fa',
        },
      }}
    >
      <App>
        <QueryClientProvider client={queryClient}>
          <HomePage />
        </QueryClientProvider>
      </App>
    </ConfigProvider>
  </StrictMode>,
);
