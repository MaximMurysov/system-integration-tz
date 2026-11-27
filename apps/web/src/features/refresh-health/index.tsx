import { Button } from 'antd';

export function RefreshHealth({
  running,
  refresh,
}: {
  running: boolean;
  refresh: () => void;
}) {
  return (
    <Button disabled={running} aria-busy={running} onClick={refresh}>
      Проверить снова
    </Button>
  );
}
