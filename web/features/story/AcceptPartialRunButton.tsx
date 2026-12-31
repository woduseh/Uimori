export function AcceptPartialRunButton({
  judgeRefusal,
  judgmentPending,
  disabled,
  onClick,
}: {
  judgeRefusal: boolean;
  judgmentPending?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={judgeRefusal ? 'secondary' : 'primary'}
      disabled={disabled}
      title={
        judgmentPending
          ? '모델을 다시 호출하지 않고 이 응답을 정식 장면으로 반영해요.'
          : judgeRefusal
            ? '거절 판정 오탐인 경우 이 응답을 정식 장면으로 반영해요.'
            : '여기까지 받아온 본문의 불완전한 꼬리를 정리해 정식 장면으로 반영해요.'
      }
      onClick={onClick}
    >
      {judgeRefusal || judgmentPending ? '그대로 본문에 반영' : '본문으로 살리기'}
    </button>
  );
}
