export default function Home() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-3xl font-semibold tracking-tight text-foreground">
        Ordo
      </h1>
      <p className="max-w-sm text-sm text-muted-foreground">
        Open this Mini App inside Telegram to start chatting.
      </p>
    </main>
  );
}
