import { FaCog, FaKey, FaLock, FaUserEdit } from 'react-icons/fa'
import { FaArrowsRotate, FaBolt } from 'react-icons/fa6'
import { ApiSecretTypeChoices, SecretTagType } from '@/apollo/graphql'
import { FilterHeading, FilterPopover, FilterRow } from '@/components/common/FilterPopover'
import { SecretFilter, EMPTY_SECRET_FILTER, activeFilterCount } from '@/utils/secrets'

const FilterMenu = ({
  filter,
  setFilter,
  availableTags,
  onOpenChange,
}: {
  filter: SecretFilter
  setFilter: (filter: SecretFilter) => void
  availableTags: SecretTagType[]
  onOpenChange?: (open: boolean) => void
}) => {
  const count = activeFilterCount(filter)

  const toggleType = (type: ApiSecretTypeChoices) =>
    setFilter({
      ...filter,
      types: filter.types.includes(type)
        ? filter.types.filter((t) => t !== type)
        : [...filter.types, type],
    })

  const toggleBool = (key: 'rotating' | 'dynamic' | 'overridden') =>
    setFilter({ ...filter, [key]: !filter[key] })

  const toggleTag = (id: string) =>
    setFilter({
      ...filter,
      tagIds: filter.tagIds.includes(id)
        ? filter.tagIds.filter((t) => t !== id)
        : [...filter.tagIds, id],
    })

  return (
    <FilterPopover
      count={count}
      onClear={() => setFilter(EMPTY_SECRET_FILTER)}
      onOpenChange={onOpenChange}
    >
      <FilterHeading label="Type" hint="type:" />
      <FilterRow
        active={filter.types.includes(ApiSecretTypeChoices.Config)}
        onToggle={() => toggleType(ApiSecretTypeChoices.Config)}
        icon={<FaCog className="text-blue-500 shrink-0" />}
        label="Config"
      />
      <FilterRow
        active={filter.types.includes(ApiSecretTypeChoices.Secret)}
        onToggle={() => toggleType(ApiSecretTypeChoices.Secret)}
        icon={<FaKey className="shrink-0" />}
        label="Secret"
      />
      <FilterRow
        active={filter.types.includes(ApiSecretTypeChoices.Sealed)}
        onToggle={() => toggleType(ApiSecretTypeChoices.Sealed)}
        icon={<FaLock className="text-red-500 shrink-0" />}
        label="Sealed"
      />

      <FilterHeading label="Management" hint="is:" divider />
      <FilterRow
        active={filter.rotating}
        onToggle={() => toggleBool('rotating')}
        icon={<FaArrowsRotate className="text-emerald-500 shrink-0" />}
        label="Rotating"
      />
      <FilterRow
        active={filter.dynamic}
        onToggle={() => toggleBool('dynamic')}
        icon={<FaBolt className="text-emerald-500 shrink-0" />}
        label="Dynamic"
      />
      <FilterRow
        active={filter.overridden}
        onToggle={() => toggleBool('overridden')}
        icon={<FaUserEdit className="shrink-0" />}
        label="Overridden"
      />

      {availableTags.length > 0 && (
        <>
          <FilterHeading label="Tags" hint="tag:" divider />
          {availableTags.map((tag) => (
            <FilterRow
              key={tag.id}
              active={filter.tagIds.includes(tag.id)}
              onToggle={() => toggleTag(tag.id)}
              icon={
                <span
                  className="w-2.5 h-2.5 rounded-full shrink-0"
                  style={{ backgroundColor: tag.color }}
                />
              }
              label={tag.name}
            />
          ))}
        </>
      )}
    </FilterPopover>
  )
}

export default FilterMenu
