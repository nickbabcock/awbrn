import { useId, useRef, useState } from "react";
import { fieldBox, fieldError, fieldLabel } from "#/ui/Field.tsx";
import { IconUpload } from "#/ui/icons.tsx";
import { css } from "#styled/css";
import { VisuallyHidden } from "#styled/jsx";

/** Takes one file, from the disk or dropped on it. */
export function FileInput({
  extension,
  label,
  onChange,
  value,
}: {
  /** The one kind of file it takes, as `.json`. */
  extension: string;
  label: string;
  onChange: (file: File) => void;
  value: File | null;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [isOver, setIsOver] = useState(false);
  const [isRefused, setIsRefused] = useState(false);
  const take = (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    // A dropped file can be of any kind.
    const isTaken = file.name.toLowerCase().endsWith(extension);
    setIsRefused(!isTaken);
    if (isTaken) onChange(file);
  };
  return (
    <div className={css({ display: "grid", gap: "1", minInlineSize: "0" })}>
      <span className={css(fieldLabel)} id={id}>
        {label}
      </span>
      <button
        aria-describedby={`${id}-error`}
        aria-labelledby={`${id} ${id}-file`}
        className={css(fieldBox, styles.drop, isOver && { borderColor: "mark" })}
        onClick={() => input.current?.click()}
        onDragLeave={() => setIsOver(false)}
        onDragOver={(event) => {
          event.preventDefault();
          setIsOver(true);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setIsOver(false);
          take(event.dataTransfer.files);
        }}
        type="button"
      >
        <IconUpload size={16} />
        <span className={css(styles.name)} id={`${id}-file`}>
          {value?.name ?? "Choose file"}
        </span>
      </button>
      <div aria-live="polite" id={`${id}-error`}>
        {isRefused ? <p className={css(fieldError)}>Choose a {extension} file</p> : null}
      </div>
      <VisuallyHidden>
        <input
          accept={extension}
          aria-hidden="true"
          onChange={(event) => {
            take(event.target.files);
            // The same file again is a change again.
            event.target.value = "";
          }}
          ref={input}
          tabIndex={-1}
          type="file"
        />
      </VisuallyHidden>
    </div>
  );
}

const styles = {
  drop: css.raw({
    borderStyle: "dashed",
    color: "text.secondary",
    textAlign: "start",
    cursor: "pointer",
    outlineStyle: { base: "none", _focusVisible: "solid", _inputFocus: "none" },
  }),
  name: css.raw({ minInlineSize: "0", overflow: "hidden", textOverflow: "ellipsis" }),
};
