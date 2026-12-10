// The files on their way up, in a small raised group at the bottom of the screen: each one's name,
// state, bytes sent and the controls that fit its state.
import { Button, Group, GroupActions, Icon, Row } from "@vanr/ui";
import { Pause, Play, RotateCw, X } from "lucide-react";
import { useErrorMessage } from "../../../app/screens.tsx";
import { useLocale, useMessages } from "../../../i18n/react.tsx";
import { formatBytes } from "../shared.tsx";
import { isLive, type UploadItem, type useUploadQueue } from "./upload-queue.ts";

type Queue = ReturnType<typeof useUploadQueue>;

export function UploadTray({ queue }: { queue: Queue }) {
  const t = useMessages("files");
  if (queue.items.length === 0) return null;
  const busy = queue.items.some((item) => item.state === "sending" || item.state === "queued");
  return (
    <div className="drive-tray">
      <Group list aria-label={t("upload.title")}>
        {queue.items.map((item) => (
          <UploadRow key={item.id} item={item} queue={queue} />
        ))}
        {!busy && (
          <GroupActions>
            <Button size="sm" variant="quiet" onClick={() => queue.clearFinished()}>
              {t("upload.clear")}
            </Button>
          </GroupActions>
        )}
      </Group>
    </div>
  );
}

function UploadRow({ item, queue }: { item: UploadItem; queue: Queue }) {
  const t = useMessages("files");
  const { locale } = useLocale();
  const describe = useErrorMessage("files");
  const name = item.file.name;
  const why =
    item.state === "failed" && item.error !== undefined
      ? describe(item.error)
      : item.state === "tooBig"
        ? t("upload.tooBigWhy")
        : null;
  return (
    <Row
      kind="property"
      className="drive-upload"
      title={name}
      detail={
        <span className="drive-upload__state" data-state={item.state}>
          <span role="status">{t(`upload.state.${item.state}`)}</span>
          {why !== null && <span className="drive-upload__why">{why}</span>}
        </span>
      }
      {...(isLive(item) && {
        value: (
          <>
            <progress
              className="drive-upload__progress"
              max={item.file.size || 1}
              value={item.sent}
              aria-label={t("upload.progressOf", { name })}
            />
            {t("upload.progress", {
              sent: formatBytes(item.sent, locale),
              total: formatBytes(item.file.size, locale),
            })}
          </>
        ),
      })}
      trailing={
        isLive(item) || item.state === "failed" ? <Controls item={item} queue={queue} name={name} /> : null
      }
    />
  );
}

function Controls({ item, queue, name }: { item: UploadItem; queue: Queue; name: string }) {
  const t = useMessages("files");
  return (
    <span className="drive-upload__controls">
      {item.state === "sending" && (
        <Button
          size="sm"
          variant="ghost"
          icon={<Icon icon={Pause} />}
          aria-label={t("upload.pause", { name })}
          onClick={() => queue.pause(item.id)}
        />
      )}
      {item.state === "paused" && (
        <Button
          size="sm"
          variant="ghost"
          icon={<Icon icon={Play} />}
          aria-label={t("upload.resume", { name })}
          onClick={() => queue.resume(item.id)}
        />
      )}
      {item.state === "failed" && (
        <Button
          size="sm"
          variant="ghost"
          icon={<Icon icon={RotateCw} />}
          aria-label={t("upload.retry", { name })}
          onClick={() => queue.resume(item.id)}
        />
      )}
      {isLive(item) && (
        <Button
          size="sm"
          variant="ghost"
          icon={<Icon icon={X} />}
          aria-label={t("upload.cancel", { name })}
          onClick={() => queue.cancel(item.id)}
        />
      )}
    </span>
  );
}
