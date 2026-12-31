// What pays for the chat: the ways the user approved on this device, and adding another.
import { signal, Text, View } from "nsh";
import { Radio, RadioGroup } from "nsh/base";
import { Button, Icon, IconButton, icons, LIT, Sheet } from "../ui";
import { confirmed } from "../ui/alert";
import { notify } from "../ui/Notifications";
import { type Account, type AccountStore, type Payer, payerOf } from "./account-store";
import { aboutPayer, fundingLabel } from "./account-usage";
import { t } from "./i18n";
import { SignInCode } from "./SignInCode";

function PayerText(props: { workspace: string; about: string }) {
  return (
    <View class="min-w-0 flex-1 gap-0.5">
      <Text class="truncate text-sm font-medium text-foreground">{props.workspace}</Text>
      <If when={props.about}><Text class="text-xs leading-4 text-muted-foreground">{props.about}</Text></If>
    </View>
  );
}

const ROW = `min-h-(--height-row) min-w-0 flex-1 flex-row items-center gap-3 rounded-(--radius-item) px-3 py-2.5 ${LIT} focus-visible:ring-2 focus-visible:ring-ring`;

export function PayerSheet(props: { store: AccountStore; account: Account; onClose: () => void }) {
  const { store } = props;
  void store.refresh();
  const busy = signal(false);
  const act = async (task: () => Promise<unknown>) => {
    if (busy()) return;
    busy.set(true);
    try {
      await task();
    } catch (failure) {
      console.error(failure);
      notify(t("payer.failed"), "danger");
    } finally {
      busy.set(false);
    }
  };
  const pays = ({ id }: Payer) => id === payerOf(props.account).id;
  const use = (payer: Payer) => { if (!pays(payer)) void act(() => store.usePayer(payer.id)); };
  const remove = (payer: Payer) => void act(async () => {
    if (await confirmed({ title: t("payer.removeTitle"), description: t("payer.removeAbout"), confirm: t("payer.remove"), cancel: t("common.cancel") })) await store.removePayer(payer.id);
  });
  const add = async () => { if (await store.signIn(props.account.provider, {})) props.onClose(); };
  const close = () => { store.cancel(); props.onClose(); };
  return (
    <Sheet open title={t("payer.title")} description={t("payer.about")} onClose={close}>
      <View class="gap-1">
        <RadioGroup accessibilityLabel={t("payer.title")} class="gap-1">
          <Each of={props.account.payers} key={({ id }) => id}>
            {(payer) => (
              <View class="flex-row items-center gap-1">
                <Radio accessibilityLabel={[payer().workspace, aboutPayer(payer())].filter(Boolean).join(", ")} checked={pays(payer())} disabled={busy()} onChange={() => use(payer())} class={ROW}>
                  <PayerText workspace={payer().workspace} about={aboutPayer(payer())} />
                  <If when={pays(payer())}><Icon source={icons.check} /></If>
                </Radio>
                <If when={!pays(payer())}>
                  <IconButton ghost label={t("common.pair", { name: t("payer.remove"), value: [payer().workspace, fundingLabel(payer())].filter(Boolean).join(", ") })} icon={icons.trash} disabled={busy()} onPress={() => remove(payer())} />
                </If>
              </View>
            )}
          </Each>
        </RadioGroup>
        <If when={store.waiting()} else={<View class="flex-row px-3 pt-2"><Button label={t("payer.add")} icon={icons.plus} onPress={() => void add()} /></View>}>
          <View role="status" class="flex-row flex-wrap items-center gap-3 px-3 pt-2">
            <Text class="min-w-0 flex-1 basis-48 text-sm text-muted-foreground">{t("payer.browser")}</Text>
            <SignInCode account={store} />
            <Button label={t("common.cancel")} onPress={store.cancel} />
          </View>
        </If>
        <If when={store.error()}>{(error) => <Text role="alert" class="px-3 pt-2 text-sm text-destructive">{t(error())}</Text>}</If>
      </View>
    </Sheet>
  );
}

/** Which one to add, where the provider's page did not ask. */
export function ChoosePayerSheet(props: { store: AccountStore }) {
  const { store } = props;
  return (
    <If when={store.choosing()}>
      {(question) => (
        <Sheet open title={t("payer.chooseTitle")} description={question().options.length ? t("payer.chooseAbout") : t("payer.none")} onClose={() => question().answer()}
          footer={<Button label={question().options.length ? t("common.cancel") : t("common.ok")} onPress={() => question().answer()} />}>
          <View class="gap-1">
            <Each of={question().options} key={({ id }) => id}>
              {(option) => (
                <Button wide size="md" label={`${option().workspace} · ${fundingLabel(option())}`} onPress={() => question().answer(option().id)} />
              )}
            </Each>
          </View>
        </Sheet>
      )}
    </If>
  );
}
