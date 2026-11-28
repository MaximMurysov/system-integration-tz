import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw/http';
import { beforeEach, expect, it } from 'vitest';
import { server } from './test-server';
import { show, task } from './tasks-test-fixture';

beforeEach(() => sessionStorage.clear());

it('normalizes both complete fields before applying their length limits', async () => {
  const received: unknown[] = [];
  server.use(
    http.post('http://status.test/api/tasks', async ({ request }) => {
      received.push(await request.json());
      return HttpResponse.json(task, { status: 201 });
    }),
  );
  show();
  const title = await screen.findByLabelText('Название');
  const description = screen.getByLabelText('Описание');
  const submit = screen.getByRole('button', { name: 'Создать задание' });
  const user = userEvent.setup();

  fireEvent.change(title, {
    target: { value: '  ' + 'e\u0301'.repeat(200) + '  ' },
  });
  fireEvent.change(description, {
    target: { value: '  a\r\n' + 'e\u0301'.repeat(1998) + '  ' },
  });
  await user.click(submit);
  await screen.findByText('Задание создано.');
  expect(received).toEqual([
    { title: 'é'.repeat(200), description: 'a\n' + 'é'.repeat(1998) },
  ]);

  fireEvent.change(title, { target: { value: 'e\u0301'.repeat(201) } });
  fireEvent.change(description, { target: { value: 'e\u0301'.repeat(2001) } });
  await user.click(submit);
  await screen.findByText(/От 1 до 200 символов/);
  await screen.findByText(/От 1 до 2000 символов/);
  expect(received).toHaveLength(1);
});
