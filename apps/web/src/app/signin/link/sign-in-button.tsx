/** The one button that uses an emailed link. `name` says which kind of link `value` is from. */
export function SignInButton({
  name,
  value,
  next,
}: {
  name: "t" | "a";
  value: string;
  next: string;
}) {
  return (
    <form action="/signin/link/continue" method="post">
      <input name={name} type="hidden" value={value} />
      <input name="next" type="hidden" value={next} />
      <button
        className="w-full rounded-md bg-foreground px-4 py-3 font-bold text-background"
        type="submit"
      >
        Sign in
      </button>
    </form>
  );
}
