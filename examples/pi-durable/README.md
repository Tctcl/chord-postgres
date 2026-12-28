# pi-durable on Postgres

A conversation that is stored in Postgres and survives restarts. It needs Docker and Node 22.19 or newer, and no API key.

```bash
git clone https://github.com/Tctcl/chord-postgres.git
cd chord-postgres/examples/pi-durable
npm install
npm run db        # Postgres in Docker, on 127.0.0.1:55433
npm start "Hello!"
npm start "Do you still know me?"
```

The second start is a new process, and it prints both turns.

Now stop one in the middle: run `npm start "Tell me more"` and press Ctrl+C while it is answering. The next start keeps
what was already written, answers that message again, and then takes your new one.

- [`chat.ts`](chat.ts) is the whole program. The Postgres part is the `postgresStorage` call.
- Set `OPENAI_API_KEY` before the first start to talk to a real model, and `DATABASE_URL` to use your own database.
- `npm run db:reset` removes the container and the conversation.
